const $ = (selector) => document.querySelector(selector);
const STATUS_LABELS = {
  open: 'Searching',
  claimed: 'Verified — waiting for handover',
  review: 'With the help desk',
  returned: 'Returned',
};
const STEPS = ['Reported', 'Analysed', 'Matched', 'Verified', 'Returned'];

let config = null;
let currentUser = null;
let csrfToken = '';
let reportType = 'lost';
let currentStep = 1;
let photoPayload = null;
let previewUrl = '';
const dialogStack = [];
let pendingConfirm = null;
let pollTimer = null;
let lastReportsSnapshot = '';
let activeFilter = 'all';
const knownMatchIds = new Set();

/** Builds a DOM node. Text is always inserted as text, never as HTML. */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) node.append(child);
  }
  return node;
}

function field(labelText, props) {
  const input = el('input', { required: true, maxLength: 100, autocomplete: 'off', ...props });
  return el('label', {}, labelText, input);
}

function list(items, format) {
  return el('ul', {}, ...items.map((item) => el('li', { textContent: format(item) })));
}

async function api(path, { method, body, token } = {}) {
  const verb = method ?? (body !== undefined ? 'POST' : 'GET');
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (verb !== 'GET' && csrfToken) headers['x-csrf-token'] = csrfToken;

  const response = await fetch(path, {
    method: verb,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (data?.csrfToken) csrfToken = data.csrfToken;
  if (!response.ok) throw new Error(data.error || 'Request failed.');
  return data;
}

function announce(message, isError = false) {
  $('#status').textContent = isError ? '' : message;
  $('#error').textContent = isError ? message : '';
}

function conclude(message, isError = false) {
  announce(message, isError);
  $(isError ? '#error' : '#status').focus();
}

async function guard(button, action) {
  if (button) button.disabled = true;
  announce('');
  try {
    await action();
  } catch (error) {
    announce(error.message, true);
    $('#error').focus();
  } finally {
    if (button) button.disabled = false;
  }
}

function onSubmit(form, action) {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    guard(event.submitter ?? form.querySelector('button[type="submit"]'), () => action(new FormData(form), form));
  });
}

function openDialog(id, trigger = document.activeElement) {
  const safeTrigger = trigger instanceof HTMLElement && trigger !== document.body && trigger.isConnected ? trigger : $('#main');
  dialogStack.push(safeTrigger);
  const dialog = $(`#${id}`);
  if (!dialog.open) dialog.showModal();
}

function closeDialog(id) {
  const dialog = $(`#${id}`);
  if (dialog.open) dialog.close();
}

function wireDialogs() {
  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.addEventListener('close', () => {
      const target = dialogStack.pop();
      if (target && target.isConnected && target !== document.body) target.focus();
      else $('#main').focus();
    });
  }
  for (const btn of document.querySelectorAll('[data-close-dialog]')) {
    btn.addEventListener('click', () => closeDialog(btn.getAttribute('data-close-dialog')));
  }
  $('#dialog-match-view').addEventListener('click', () => {
    closeDialog('dialog-match');
    navigateTo('mine');
  });
  $('#copy-handover-code').addEventListener('click', async () => {
    const code = $('#dialog-handover-code').textContent.trim();
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      $('#copy-feedback').textContent = 'Handover code copied to clipboard.';
    } catch {
      $('#copy-feedback').textContent = 'Copy failed — please copy the 6-digit code manually.';
    }
  });
  $('#dialog-confirm-yes').addEventListener('click', async () => {
    const action = pendingConfirm;
    pendingConfirm = null;
    closeDialog('dialog-confirm');
    if (action) await action();
  });
}

function clearPhoto() {
  photoPayload = null;
  if (previewUrl) {
    URL.revokeObjectURL(previewUrl);
    previewUrl = '';
  }
  $('#photo').value = '';
  $('#photo-preview').hidden = true;
  $('#photo-preview').removeAttribute('src');
  $('#photo-preview-wrap').hidden = true;
}

/** Strips EXIF/GPS metadata via canvas, builds 64-bin colour signature, and provides a safe blob: preview URL. */
async function handlePhotoSelection(file) {
  if (!file || !file.size) {
    clearPhoto();
    return;
  }
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1024 / Math.max(bitmap.width, bitmap.height));
  const canvas = el('canvas', {
    width: Math.max(1, Math.round(bitmap.width * scale)),
    height: Math.max(1, Math.round(bitmap.height * scale)),
  });
  const context = canvas.getContext('2d');
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  if (bitmap.close) bitmap.close();

  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
  const signature = new Array(64).fill(0);
  for (let i = 0; i < pixels.length; i += 4) {
    signature[(pixels[i] >> 6) * 16 + (pixels[i + 1] >> 6) * 4 + (pixels[i + 2] >> 6)] += 1;
  }
  const data = canvas.toDataURL('image/jpeg', 0.8).split(',')[1];
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.8));

  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = URL.createObjectURL(blob);
  $('#photo-preview').src = previewUrl;
  $('#photo-preview').hidden = false;
  $('#photo-preview-wrap').hidden = false;
  photoPayload = { image: { mime: 'image/jpeg', data }, imageSignature: signature };
}

function renderChallenges(reset = true) {
  const { prompts } = config.categories[$('#category').value];
  if (reset) {
    $('#challenges').replaceChildren(
      ...prompts.map((prompt, i) =>
        el('div', { className: 'challenge' },
          field(`Question ${i + 1}`, { name: `question${i}`, value: prompt, maxLength: 150, required: i === 0 }),
          field(`Secret answer ${i + 1}`, { name: `answer${i}`, required: i === 0 }),
        ),
      ),
    );
  }
  $('#add-challenge').hidden = $('#challenges').children.length >= 3;
}

function addChallengeRow() {
  const count = $('#challenges').children.length;
  if (count >= 3) return;
  $('#challenges').append(
    el('div', { className: 'challenge' },
      field(`Question ${count + 1}`, { name: `question${count}`, maxLength: 150, required: false }),
      field(`Secret answer ${count + 1}`, { name: `answer${count}`, required: false }),
    ),
  );
  $('#add-challenge').hidden = $('#challenges').children.length >= 3;
}

function totalSteps() {
  return reportType === 'found' ? 4 : 3;
}

function setWizardStep(step, moveFocus = true) {
  const maxStep = totalSteps();
  currentStep = Math.max(1, Math.min(maxStep, step));
  $('#wizard-progress').textContent = `Step ${currentStep} of ${maxStep}`;
  for (let i = 1; i <= 4; i += 1) {
    $(`#step-${i}`).hidden = i !== currentStep;
  }
  const found = reportType === 'found';
  $('#step-3-next').hidden = !found;
  $('#step-3-submit').hidden = found;
  $('#challenge-fields').disabled = !found || currentStep !== 4;
  if (moveFocus) $(`#step-${currentStep} h3`)?.focus();
}

function validateStep(stepIndex) {
  const container = $(`#step-${stepIndex}`);
  for (const control of container.querySelectorAll('input, select, textarea')) {
    if (!control.checkValidity()) {
      control.reportValidity();
      return false;
    }
  }
  return true;
}

function showReportForm(type) {
  reportType = type;
  const found = type === 'found';
  const now = new Date();
  $('#occurredAt').max = new Date(now - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  $('#report-title').textContent = found ? 'Report an item you found' : 'Report an item you lost';
  $('#location-label').textContent = found ? 'Where did you find it?' : 'Where did you last have it?';
  $('#when-label').textContent = found ? 'When did you find it?' : 'When did you lose it?';
  setWizardStep(1, false);
}

async function submitReport(formData, formEl) {
  const challenges = [];
  for (let i = 0; i < 3; i += 1) {
    const question = formData.get(`question${i}`);
    const answer = formData.get(`answer${i}`);
    if (answer && String(answer).trim()) {
      challenges.push({ question, answer });
    }
  }
  const rawWhen = formData.get('occurredAt');
  const parsedWhen = rawWhen ? new Date(rawWhen) : null;
  if (!parsedWhen || Number.isNaN(parsedWhen.getTime())) {
    throw new Error('Please enter a valid date and time.');
  }
  const body = {
    type: reportType,
    category: formData.get('category'),
    title: formData.get('title'),
    description: formData.get('description'),
    location: formData.get('location'),
    occurredAt: parsedWhen.toISOString(),
    ...(photoPayload ?? {}),
    ...(reportType === 'found' && { challenges }),
  };

  const created = await api('/api/items', { body });
  formEl.reset();
  clearPhoto();
  renderChallenges(true);
  navigateTo('mine', { moveFocus: !created.matches?.length });
  conclude('Report saved. Agents have updated your dashboard.');
  if (created.matches?.length) {
    const top = created.matches[0];
    knownMatchIds.add(`${created.id}:${top.itemId}`);
    $('#dialog-match-body').textContent =
      `Found a ${Math.round(top.score * 100)}% match in ${top.area} (${top.matchSource === 'ai' ? 'AI photo match' : 'fallback matching'}). Answer the ownership questions in My reports to claim it.`;
    openDialog('dialog-match', $('#mine-title'));
  }
}

function buildStepper(item) {
  const states = ['done', 'done', 'pending', 'pending', 'pending'];
  if (item.status === 'returned') {
    states.fill('done');
  } else if (item.status === 'claimed') {
    states[2] = 'done';
    states[3] = 'done';
    states[4] = 'active';
  } else if (item.status === 'review') {
    states[2] = 'done';
    states[3] = 'review';
  } else if (item.hasMatch) {
    states[2] = 'active';
  } else {
    states[1] = 'active';
  }

  return el('ol', { className: 'stepper', ariaLabel: 'Recovery progress' },
    ...STEPS.map((label, i) => {
      const text = i === 3 && item.status === 'review' ? 'With the help desk' : label;
      const attrs = { 'data-state': states[i], textContent: text };
      if (states[i] === 'active' || states[i] === 'review') attrs['aria-current'] = 'step';
      return el('li', attrs);
    }),
  );
}

function matchSourceBadge(matchSource) {
  if (matchSource === 'ai') return el('span', { className: 'badge badge-ai', textContent: 'AI visual photo match' });
  if (matchSource === 'fallback') return el('span', { className: 'badge badge-fallback', textContent: 'Fallback matching (colour & text)' });
  return el('span', { className: 'badge', textContent: 'Attribute match' });
}

function claimForm(item, match, index) {
  const form = el('form', { className: 'match' },
    el('div', { className: 'card-head' },
      el('h4', { textContent: `Match ${index + 1}: ${Math.round(match.score * 100)}% similarity` }),
      matchSourceBadge(match.matchSource),
    ),
    el('p', { textContent: `${match.category} • ${match.area} • Found ${match.foundOn}` }),
    list(match.reasons, (reason) => reason),
    ...match.questions.map((q, qi) => field(q, { name: `answer${qi}` })),
    el('button', { type: 'submit', textContent: 'Verify ownership and claim' }),
  );

  onSubmit(form, async (data) => {
    const answers = match.questions.map((_, qi) => data.get(`answer${qi}`));
    const result = await api(`/api/items/${item.id}/claims`, { body: { foundId: match.itemId, answers } });
    await renderReports();
    if (result.outcome === 'verified') {
      $('#dialog-handover-code').textContent = result.handoverCode;
      $('#copy-feedback').textContent = '';
      conclude('Ownership verified.');
      openDialog('dialog-handover', $('#mine-title'));
    } else {
      $('#dialog-claim-failed-body').textContent = result.outcome === 'escalated'
        ? 'Too many incorrect answers. This item has been escalated to the campus help desk for review.'
        : `Answers did not match. ${result.attemptsLeft} item attempt(s) left (${result.userAttemptsLeft} account attempt(s) left).`;
      conclude('Verification did not match.', true);
      openDialog('dialog-claim-failed', $('#mine-title'));
    }
  });
  return form;
}

function handoverForm(item) {
  const form = el('form', { className: 'match' },
    el('h4', { textContent: 'Complete handover' }),
    field('6-digit handover code from the owner', { name: 'code', inputMode: 'numeric', pattern: '\\d{6}', maxLength: 6 }),
    el('button', { type: 'submit', textContent: 'Confirm handover' }),
  );
  onSubmit(form, async (data) => {
    await api(`/api/items/${item.id}/handover`, { body: { code: data.get('code') } });
    await renderReports();
    conclude('Handover complete.');
    openDialog('dialog-returned', $('#mine-title'));
  });
  return form;
}

function reportCard(item) {
  const showCodeBtn = item.type === 'lost' && item.status === 'claimed' && item.handoverCode
    ? el('button', {
        type: 'button',
        textContent: 'Show handover code',
        onclick: (e) => {
          $('#dialog-handover-code').textContent = item.handoverCode;
          $('#copy-feedback').textContent = '';
          openDialog('dialog-handover', e.currentTarget);
        },
      })
    : null;

  const withdrawBtn = item.status === 'open'
    ? el('button', {
        type: 'button',
        className: 'secondary',
        textContent: 'Withdraw report',
        onclick: (e) => {
          $('#dialog-confirm-body').textContent = `Withdraw "${item.title}"? This permanently removes the report and its photo.`;
          pendingConfirm = () => guard(null, async () => {
            await api(`/api/items/${item.id}`, { method: 'DELETE' });
            await renderReports();
            conclude('Report withdrawn.');
          });
          openDialog('dialog-confirm', e.currentTarget);
        },
      })
    : null;

  return el('article', {},
    el('div', { className: 'card-head' },
      el('h3', { textContent: `${item.type === 'lost' ? 'Lost' : 'Found'}: ${item.title}` }),
      el('span', { className: 'badge', textContent: STATUS_LABELS[item.status] ?? item.status }),
    ),
    el('p', { className: 'hint', textContent: `${item.categoryLabel} • ${item.areaLabel} • ${new Date(item.occurredAt).toLocaleString()}` }),
    item.hasPhoto && el('p', {}, el('span', { className: 'badge badge-ai', textContent: 'Photo stored securely (EXIF stripped)' })),
    buildStepper(item),
    showCodeBtn,
    item.notifications.length > 0 && list([...item.notifications].reverse(), (n) => n.message),
    ...(item.matches ?? []).map((match, i) => claimForm(item, match, i)),
    item.type === 'found' && item.status === 'claimed' && handoverForm(item),
    withdrawBtn,
    el('details', {},
      el('summary', { textContent: 'What the agents did' }),
      list(item.trail, (t) => `${t.agent} agent: ${t.message}`),
    ),
  );
}

const FILTERS = [
  ['all', 'All'],
  ['lost', 'Lost'],
  ['found', 'Found'],
  ['matched', 'Matched / Handover'],
  ['returned', 'Returned'],
];

function matchesFilter(item) {
  if (activeFilter === 'lost') return item.type === 'lost';
  if (activeFilter === 'found') return item.type === 'found';
  if (activeFilter === 'matched') return item.status === 'claimed' || item.status === 'review' || item.hasMatch;
  if (activeFilter === 'returned') return item.status === 'returned';
  return true;
}

function renderDashboardControls(reports) {
  const stats = [
    ['Total', reports.length],
    ['Searching', reports.filter((r) => r.status === 'open').length],
    ['Matched / Handover', reports.filter((r) => r.status === 'claimed' || r.status === 'review' || r.hasMatch).length],
    ['Returned', reports.filter((r) => r.status === 'returned').length],
  ];
  $('#dashboard-summary').replaceChildren(
    ...stats.map(([label, value]) =>
      el('div', { className: 'stat-card' },
        el('span', { className: 'stat-value', textContent: String(value) }),
        el('span', { className: 'stat-label', textContent: label }),
      ),
    ),
  );
  $('#dashboard-filters').replaceChildren(
    ...FILTERS.map(([id, label]) =>
      el('button', {
        type: 'button',
        className: 'secondary',
        textContent: label,
        ariaPressed: String(activeFilter === id),
        onclick: () => {
          activeFilter = id;
          renderReports({ force: true }).catch(() => {});
        },
      }),
    ),
  );
}

async function renderReports({ silent = false, force = false } = {}) {
  if (!currentUser) {
    lastReportsSnapshot = '';
    $('#dashboard-summary').replaceChildren();
    $('#dashboard-filters').replaceChildren();
    $('#reports').replaceChildren(el('p', { textContent: 'Please sign in to view your reports.' }));
    return;
  }
  const { reports } = await api('/api/items');
  let newMatchAlert = null;
  for (const item of reports) {
    for (const match of item.matches ?? []) {
      const key = `${item.id}:${match.itemId}`;
      if (!knownMatchIds.has(key)) {
        knownMatchIds.add(key);
        if (silent && !newMatchAlert) newMatchAlert = match;
      }
    }
  }

  const snapshot = JSON.stringify({ reports, activeFilter });
  const reportsNode = $('#reports');
  const userTyping = [...reportsNode.querySelectorAll('input')].some((input) => input.value.trim().length > 0);
  const userInteracting = reportsNode.contains(document.activeElement) || userTyping;

  if (force || !silent || (snapshot !== lastReportsSnapshot && !userInteracting)) {
    lastReportsSnapshot = snapshot;
    renderDashboardControls(reports);
    const filtered = reports.filter(matchesFilter);
    const emptyText = reports.length
      ? 'No reports match this filter.'
      : 'No reports yet. Use "I lost something" or "I found something" to file one.';
    const empty = el('p', { textContent: emptyText });
    reportsNode.replaceChildren(...(filtered.length ? filtered.map(reportCard) : [empty]));
  }

  if (newMatchAlert) {
    $('#dialog-match-body').textContent = `A new ${Math.round(newMatchAlert.score * 100)}% match arrived in ${newMatchAlert.area}.`;
    openDialog('dialog-match', $('#mine-title'));
  }
}

async function renderReviews(key) {
  const { reviews } = await api('/api/admin/reviews', { token: key });
  const cards = reviews.map((review) => {
    const decide = (decision, label, lostId) => {
      const button = el('button', { type: 'button', className: decision === 'reject' ? 'secondary' : '', textContent: label });
      button.addEventListener('click', (e) => {
        $('#dialog-confirm-body').textContent = `${label} for "${review.found.title}"?`;
        pendingConfirm = () => guard(button, async () => {
          await api(`/api/admin/reviews/${review.foundId}`, { token: key, body: { decision, lostId } });
          await renderReviews(key);
          conclude('Decision saved.');
        });
        openDialog('dialog-confirm', e.currentTarget);
      });
      return button;
    };
    return el('article', {},
      el('h3', { textContent: review.found.title }),
      el('p', { textContent: `Reason: ${review.reason}` }),
      el('p', { textContent: `Finder wrote: ${review.found.description || '(nothing)'}` }),
      el('p', { textContent: `Claimant wrote: ${review.lost.title}. ${review.lost.description}` }),
      list(review.questions, (q, i) => `${q} Claimant answered: ${review.answers[i] ?? '(none)'}`),
      el('p', { className: 'hint', textContent: 'Check proof of ownership in person before approving.' }),
      decide('approve', 'Approve claim'),
      decide('reject', 'Reject claim'),
      ...review.others.map((other) =>
        el('div', { className: 'match' },
          el('p', { textContent: `Another matching report: ${other.title}. ${other.description}` }),
          decide('approve', `Approve "${other.title}" instead`, other.lostId),
        ),
      ),
    );
  });
  $('#reviews').replaceChildren(...(cards.length ? cards : [el('p', { textContent: 'Nothing to review.' })]));
}

function updateAuthUI() {
  const signedIn = Boolean(currentUser);
  $('#session-bar').hidden = !signedIn;
  $('#user-greeting').textContent = signedIn ? `${currentUser.name} (${currentUser.email})` : '';
  $('#nav-auth').hidden = signedIn;
  $('#nav-lost').hidden = !signedIn;
  $('#nav-found').hidden = !signedIn;
  $('#nav-mine').hidden = !signedIn;
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startPollingIfActive() {
  stopPolling();
  if (!currentUser || document.hidden || location.hash !== '#mine') return;
  pollTimer = setInterval(() => {
    if (!document.hidden && currentUser && location.hash === '#mine') {
      renderReports({ silent: true }).catch(() => {});
    }
  }, 5000);
}

function navigateTo(hash, { moveFocus = true } = {}) {
  history.replaceState(null, '', `#${hash}`);
  route(moveFocus);
}

function route(moveFocus = true) {
  let hash = location.hash.slice(1) || (currentUser ? 'mine' : 'auth');
  if (hash === 'main') hash = currentUser ? 'mine' : 'auth';
  if (!currentUser && ['lost', 'found', 'mine'].includes(hash)) hash = 'auth';
  if (currentUser && hash === 'auth') hash = 'mine';

  const sectionName = hash === 'lost' || hash === 'found' ? 'report' : ['auth', 'mine', 'desk'].includes(hash) ? hash : 'auth';
  announce('');
  for (const section of document.querySelectorAll('main > section')) {
    section.hidden = section.id !== sectionName;
  }
  for (const link of document.querySelectorAll('nav a')) {
    if (link.hash === `#${hash}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (sectionName === 'report') showReportForm(hash === 'found' ? 'found' : 'lost');
  if (sectionName === 'mine') renderReports().catch((err) => announce(err.message, true));
  startPollingIfActive();
  if (moveFocus) $(`#${sectionName} h2`).focus();
}

function switchAuthTab(mode) {
  const isLogin = mode === 'login';
  $('#tab-login').setAttribute('aria-selected', String(isLogin));
  $('#tab-register').setAttribute('aria-selected', String(!isLogin));
  $('#tab-login').classList.toggle('secondary', !isLogin);
  $('#tab-register').classList.toggle('secondary', isLogin);
  $('#panel-login').hidden = !isLogin;
  $('#panel-register').hidden = isLogin;
}

const options = (table) => Object.entries(table).map(([value, { label }]) => el('option', { value, textContent: label }));

async function start() {
  wireDialogs();
  config = await api('/api/config');
  $('#category').append(...options(config.categories));
  $('#location').append(...options(config.locations));
  $('#ai-mode-note').textContent = config.aiEnabled
    ? 'AI visual matching is active (Gemini), with automatic colour-and-text fallback.'
    : 'Running in offline fallback mode (colour, text, time & location). Add GEMINI_API_KEY to enable AI photo comparison.';

  const now = new Date();
  $('#occurredAt').max = new Date(now - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  renderChallenges(true);

  $('#category').addEventListener('change', () => renderChallenges(true));
  $('#add-challenge').addEventListener('click', addChallengeRow);
  $('#photo').addEventListener('change', (e) => guard(null, () => handlePhotoSelection(e.target.files[0])));
  $('#clear-photo').addEventListener('click', clearPhoto);

  $('#step-1-next').addEventListener('click', () => { if (validateStep(1)) setWizardStep(2); });
  $('#step-2-back').addEventListener('click', () => setWizardStep(1));
  $('#step-2-next').addEventListener('click', () => { if (validateStep(2)) setWizardStep(3); });
  $('#step-3-back').addEventListener('click', () => setWizardStep(2));
  $('#step-3-next').addEventListener('click', () => { if (validateStep(3)) setWizardStep(4); });
  $('#step-4-back').addEventListener('click', () => setWizardStep(3));

  $('#tab-login').addEventListener('click', () => switchAuthTab('login'));
  $('#tab-register').addEventListener('click', () => switchAuthTab('register'));

  onSubmit($('#login-form'), async (data, form) => {
    const out = await api('/api/auth/login', {
      body: { email: data.get('email'), password: data.get('password') },
    });
    currentUser = out.user;
    form.reset();
    updateAuthUI();
    navigateTo('mine', { moveFocus: false });
    conclude(`Signed in as ${currentUser.name}.`);
  });

  onSubmit($('#register-form'), async (data, form) => {
    const out = await api('/api/auth/register', {
      body: { name: data.get('name'), email: data.get('email'), password: data.get('password') },
    });
    currentUser = out.user;
    form.reset();
    updateAuthUI();
    navigateTo('mine', { moveFocus: false });
    conclude(`Welcome, ${currentUser.name}. Your account is ready.`);
  });

  $('#logout-btn').addEventListener('click', (e) => {
    $('#dialog-confirm-body').textContent = 'Sign out of FindBack on this browser?';
    pendingConfirm = () => guard(e.currentTarget, async () => {
      await api('/api/auth/logout', { body: {} });
      currentUser = null;
      csrfToken = '';
      lastReportsSnapshot = '';
      knownMatchIds.clear();
      stopPolling();
      updateAuthUI();
      navigateTo('auth', { moveFocus: false });
      conclude('Signed out.');
    });
    openDialog('dialog-confirm', e.currentTarget);
  });

  $('.skip').addEventListener('click', (e) => {
    e.preventDefault();
    $('#main').focus();
  });

  $('#refresh-reports').addEventListener('click', (e) => guard(e.currentTarget, () => renderReports()));
  $('#report-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (currentStep < totalSteps()) {
      if (validateStep(currentStep)) setWizardStep(currentStep + 1);
      return;
    }
    if (!validateStep(currentStep)) return;
    const btn = event.submitter ?? $('#report-form button[type="submit"]:not([hidden])');
    guard(btn, () => submitReport(new FormData(event.currentTarget), event.currentTarget));
  });
  onSubmit($('#desk-form'), (data) => renderReviews(data.get('key')));

  document.addEventListener('visibilitychange', startPollingIfActive);
  window.addEventListener('hashchange', () => route());

  const me = await api('/api/auth/me');
  currentUser = me.user;
  updateAuthUI();
  route(false);
}

start().catch((error) => announce(error.message, true));
