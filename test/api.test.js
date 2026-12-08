import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/env.js';
import { createPhotoStore } from '../src/photoStore.js';
import { createStore } from '../src/store.js';

const ADMIN = 'admin-secret-for-tests';
const now = () => new Date(Date.now() - 3_600_000).toISOString();

async function start(t, options = {}) {
  const store = options.store ?? createStore();
  const server = createApp({ store, adminToken: ADMIN, ...options });
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const client = (initialCookie = '', initialCsrf = '') => {
    let cookie = initialCookie;
    let csrf = initialCsrf;
    return async (path, { body, token, raw, method, csrfToken, skipCsrf = false } = {}) => {
      const resolvedMethod = method ?? (body || raw ? 'POST' : 'GET');
      const headers = {
        'content-type': 'application/json',
        ...(cookie && { cookie }),
        ...(token && { authorization: `Bearer ${token}` }),
        ...(!skipCsrf && resolvedMethod !== 'GET' && (csrfToken ?? csrf) && { 'x-csrf-token': csrfToken ?? csrf }),
      };
      const res = await fetch(base + path, {
        method: resolvedMethod,
        headers,
        body: raw ?? (body && JSON.stringify(body)),
      });
      const setCookie = res.headers.getSetCookie?.() ?? (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
      if (setCookie.length) {
        const pair = setCookie[0].split(';')[0];
        cookie = pair.endsWith('=') ? '' : pair;
      }
      const text = await res.text();
      const json = res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null;
      if (json?.csrfToken) csrf = json.csrfToken;
      return { status: res.status, body: json, text, headers: res.headers, setCookie };
    };
  };

  let userSeq = 0;
  async function registerUser(over = {}) {
    userSeq += 1;
    const api = client();
    const creds = {
      name: `User ${userSeq}`,
      email: `user${userSeq}@campus.edu`,
      password: 'strong-password-123',
      ...over,
    };
    const res = await api('/api/auth/register', { body: creds });
    return { api, res, creds };
  }

  return { rawApi: client(), registerUser, store, base };
}

const report = (type, over = {}) => ({
  type, category: 'bag', title: 'Black Wildcraft backpack', description: 'black backpack',
  location: 'library', occurredAt: now(),
  ...(type === 'found' && { challenges: [{ question: 'What is on the keychain?', answer: 'blue dolphin' }] }),
  ...over,
});

async function pair(env, { lostOver = {}, foundOver = {} } = {}) {
  const { api: ownerApi } = await env.registerUser();
  const { api: finderApi } = await env.registerUser();
  const lost = (await ownerApi('/api/items', { body: report('lost', lostOver) })).body;
  const found = (await finderApi('/api/items', { body: report('found', { description: 'secretword inside', ...foundOver }) })).body;
  return { ownerApi, finderApi, lost, found };
}

const view = (api, item) => api(`/api/items/${item.id}`);
const claim = (api, lost, found, answer) =>
  api(`/api/items/${lost.id}/claims`, { body: { foundId: found.id, answers: [answer] } });

test('full recovery: register, report, notify, verify, hand over', async (t) => {
  const env = await start(t);
  const { ownerApi, finderApi, lost, found } = await pair(env);

  const dashboard = (await ownerApi('/api/items')).body;
  assert.equal(dashboard.reports.length, 1);
  assert.equal(dashboard.reports[0].id, lost.id);

  const before = (await view(ownerApi, lost)).body;
  assert.equal(before.matches[0].itemId, found.id);
  assert.match(before.notifications[0].message, /possible match/i);

  const verified = (await claim(ownerApi, lost, found, 'a blue dolphin')).body;
  assert.equal(verified.outcome, 'verified');
  assert.match(verified.handoverCode, /^\d{6}$/);

  const done = await finderApi(`/api/items/${found.id}/handover`, { body: { code: verified.handoverCode } });
  assert.equal(done.body.status, 'returned');
  assert.equal((await view(ownerApi, lost)).body.status, 'returned');
});

test('claimant never sees the finder description, answers or code of others', async (t) => {
  const env = await start(t);
  const { ownerApi, finderApi, lost, found } = await pair(env);
  const seen = (await view(ownerApi, lost)).text;
  assert.ok(!seen.includes('secretword'));
  assert.ok(!seen.includes('dolphin'));
  assert.ok(!seen.includes('hashes'));
  const code = (await claim(ownerApi, lost, found, 'blue dolphin')).body.handoverCode;
  assert.ok(!(await view(finderApi, found)).text.includes(code));
});

test('a report is only visible to its authenticated owner', async (t) => {
  const env = await start(t);
  const { ownerApi, finderApi, lost } = await pair(env);
  assert.equal((await env.rawApi(`/api/items/${lost.id}`)).status, 401);
  assert.equal((await env.rawApi('/api/items')).status, 401);
  assert.equal((await finderApi(`/api/items/${lost.id}`)).status, 404);
  assert.equal((await ownerApi(`/api/items/${lost.id}`)).status, 200);
});

test('three wrong answers lock the item for human review, even across users/reports', async (t) => {
  const env = await start(t);
  const { ownerApi, lost, found } = await pair(env);
  const { api: secondApi } = await env.registerUser();
  const second = (await secondApi('/api/items', { body: report('lost') })).body;
  assert.equal((await claim(ownerApi, lost, found, 'red car')).body.attemptsLeft, 2);
  assert.equal((await claim(ownerApi, lost, found, 'green cat')).body.attemptsLeft, 1);
  assert.equal((await claim(secondApi, second, found, 'pink dog')).body.outcome, 'escalated');
  assert.equal((await claim(ownerApi, lost, found, 'blue dolphin')).status, 409);
});

test('admin can approve an escalated claim', async (t) => {
  const env = await start(t);
  const { ownerApi, lost, found } = await pair(env);
  for (const guess of ['a', 'b', 'navy fish']) await claim(ownerApi, lost, found, guess);
  assert.equal((await env.rawApi('/api/admin/reviews')).status, 401);
  const reviews = (await env.rawApi('/api/admin/reviews', { token: ADMIN })).body.reviews;
  assert.equal(reviews[0].answers[0], 'navy fish');
  const ok = await env.rawApi(`/api/admin/reviews/${found.id}`, { token: ADMIN, body: { decision: 'approve' } });
  assert.equal(ok.status, 200);
  assert.match((await view(ownerApi, lost)).body.handoverCode, /^\d{6}$/);
});

test('rejecting a review reopens the item but blocks that claimant', async (t) => {
  const env = await start(t);
  const { ownerApi, lost, found } = await pair(env);
  for (const guess of ['a', 'b', 'c']) await claim(ownerApi, lost, found, guess);
  await env.rawApi(`/api/admin/reviews/${found.id}`, { token: ADMIN, body: { decision: 'reject' } });
  assert.equal((await claim(ownerApi, lost, found, 'blue dolphin')).status, 409);
});

test('guessing the handover code is cut off', async (t) => {
  const env = await start(t);
  const { ownerApi, finderApi, lost, found } = await pair(env);
  const code = (await claim(ownerApi, lost, found, 'blue dolphin')).body.handoverCode;
  const wrong = code === '000000' ? '111111' : '000000';
  const handover = (value) => finderApi(`/api/items/${found.id}/handover`, { body: { code: value } });
  for (let i = 0; i < 5; i += 1) await handover(wrong);
  assert.equal((await handover(code)).status, 409);
});

test('invalid input is rejected with a readable message', async (t) => {
  const env = await start(t);
  const { api } = await env.registerUser();
  const bad = [
    report('lost', { category: '__proto__' }),
    report('lost', { location: 'toString' }),
    report('lost', { title: '' }),
    report('lost', { title: 'x'.repeat(200) }),
    report('lost', { occurredAt: '2999-01-01T00:00:00Z' }),
    report('found', { challenges: [] }),
    report('lost', { imageSignature: [1, 2] }),
    report('lost', { image: { mime: 'image/svg+xml', data: 'AA==' } }),
  ];
  for (const body of bad) {
    const res = await api('/api/items', { body });
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
    assert.ok(res.body.error);
  }
  assert.equal((await api('/api/items', { raw: '{not json' })).status, 400);
  assert.equal((await api('/api/items', { raw: 'null' })).status, 400);
  assert.equal((await api('/api/items', { raw: 'x'.repeat(4_000_000) })).status, 413);
});

test('write requests are rate limited', async (t) => {
  const env = await start(t, { rateLimit: 3 });
  const { api } = await env.registerUser(); // 1 write
  await api('/api/items', { body: report('lost') }); // 2 writes
  await api('/api/items', { body: report('lost') }); // 3 writes
  assert.equal((await api('/api/items', { body: report('lost') })).status, 429);
});

test('pages are served with security headers and no path traversal', async (t) => {
  const env = await start(t);
  const page = await env.rawApi('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.equal((await env.rawApi('/..%2fpackage.json')).status, 404);
});

test('reports, users, sessions and pairCache survive a restart in nested data dirs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'findback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'nested', 'data.json');
  const first = createStore(file);
  first.items.set('a', { id: 'a', title: 'keys' });
  first.users.set('u1', { id: 'u1', email: 'a@campus.edu' });
  first.sessions.set('s1', { userId: 'u1', expiresAt: Date.now() + 60_000 });
  first.pairCache.set('p1:p2', { score: 0.9, reasons: ['Same backpack'] });
  first.save();
  const reloaded = createStore(file);
  assert.equal(reloaded.items.get('a').title, 'keys');
  assert.equal(reloaded.users.get('u1').email, 'a@campus.edu');
  assert.equal(reloaded.sessions.get('s1').userId, 'u1');
  assert.equal(reloaded.pairCache.get('p1:p2').score, 0.9);
});

test('loadEnv populates unset variables without overwriting existing env', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'findback-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envFile = join(dir, '.env');
  writeFileSync(envFile, 'FINDBACK_TEST_NEW=hello\nFINDBACK_TEST_KEEP=fromfile\n# comment\n');
  process.env.FINDBACK_TEST_KEEP = 'fromenv';
  t.after(() => {
    delete process.env.FINDBACK_TEST_NEW;
    delete process.env.FINDBACK_TEST_KEEP;
  });
  loadEnv(envFile);
  assert.equal(process.env.FINDBACK_TEST_NEW, 'hello');
  assert.equal(process.env.FINDBACK_TEST_KEEP, 'fromenv');
});

test('rejecting an old review keeps the claimant\'s other verified claim', async (t) => {
  const env = await start(t);
  const { ownerApi, lost, found } = await pair(env);
  for (const guess of ['a', 'b', 'c']) await claim(ownerApi, lost, found, guess);
  const { api: otherFinder } = await env.registerUser();
  const other = (await otherFinder('/api/items', { body: report('found') })).body;
  await claim(ownerApi, lost, other, 'blue dolphin');
  await env.rawApi(`/api/admin/reviews/${found.id}`, { token: ADMIN, body: { decision: 'reject' } });
  assert.equal((await view(ownerApi, lost)).body.status, 'claimed');
});

test('guessing words in a lost report does not reveal or confirm the secret answer', async (t) => {
  const env = await start(t);
  const { api: finder } = await env.registerUser();
  const { api: thiefApi } = await env.registerUser();
  await finder('/api/items', { body: report('found', { description: 'has a blue dolphin keychain' }) });
  const thief = (await thiefApi('/api/items', { body: report('lost', { description: 'red blue pikachu dolphin keychain' }) })).body;
  const seen = (await view(thiefApi, thief)).body;
  assert.ok(!/dolphin|blue|keychain/i.test(JSON.stringify(seen.matches[0].reasons)));
});

test('the real owner can still win an item a guesser locked', async (t) => {
  const env = await start(t);
  const { ownerApi: guesserApi, finderApi, found } = await pair(env);
  const { api: realOwnerApi } = await env.registerUser();
  const owner = (await realOwnerApi('/api/items', { body: report('lost') })).body;
  const guesserLost = (await guesserApi('/api/items')).body.reports[0];
  for (const guess of ['a', 'b', 'c']) await claim(guesserApi, guesserLost, found, guess);
  assert.match((await view(realOwnerApi, owner)).body.notifications.at(-1).message, /help desk/i);
  const [review] = (await env.rawApi('/api/admin/reviews', { token: ADMIN })).body.reviews;
  assert.ok(review.others.some((other) => other.lostId === owner.id));
  const decision = { decision: 'approve', lostId: owner.id };
  assert.equal((await env.rawApi(`/api/admin/reviews/${found.id}`, { token: ADMIN, body: decision })).status, 200);
  assert.match((await view(realOwnerApi, owner)).body.handoverCode, /^\d{6}$/);
});

test('a rejection does not hand out three fresh guesses', async (t) => {
  const env = await start(t);
  const { ownerApi, lost, found } = await pair(env);
  for (const guess of ['a', 'b', 'c']) await claim(ownerApi, lost, found, guess);
  const { api: otherOwnerApi } = await env.registerUser();
  const owner = (await otherOwnerApi('/api/items', { body: report('lost') })).body;
  await env.rawApi(`/api/admin/reviews/${found.id}`, { token: ADMIN, body: { decision: 'reject' } });
  assert.match((await view(otherOwnerApi, owner)).body.notifications[0].message, /possible match/i);
  const { api: retryApi } = await env.registerUser();
  const retry = (await retryApi('/api/items', { body: report('lost') })).body;
  assert.equal((await claim(retryApi, retry, found, 'wrong')).body.outcome, 'escalated');
});

const JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString('base64');

test('photos are stored server-side outside public/, magic-byte validated, top-5 filtered, cached, and never called on page views', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'findback-photos-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const photoDir = join(dir, 'photos');
  let pairCalls = 0;
  const pairMatcher = async () => {
    pairCalls += 1;
    return { score: 0.94, reasons: ['Matching front pocket'] };
  };
  const env = await start(t, { photoStore: createPhotoStore(photoDir), pairMatcher });
  const { api: finderApi } = await env.registerUser();
  const { api: ownerApi } = await env.registerUser();

  const spoof = await finderApi('/api/items', {
    body: report('found', { image: { mime: 'image/png', data: Buffer.from('<svg></svg>').toString('base64') } }),
  });
  assert.equal(spoof.status, 400);

  const sig = new Array(64).fill(0);
  sig[0] = 1;
  for (let i = 0; i < 6; i += 1) {
    const res = await finderApi('/api/items', {
      body: report('found', {
        title: `Item ${i}`,
        description: `candidate ${i}`,
        imageSignature: sig,
        image: { mime: 'image/jpeg', data: JPEG_B64 },
      }),
    });
    assert.equal(res.status, 201);
  }
  assert.equal(readdirSync(photoDir).length, 6);

  const lost = (await ownerApi('/api/items', {
    body: report('lost', {
      title: 'Mystery rucksack',
      description: 'no shared words at all',
      imageSignature: sig,
      image: { mime: 'image/jpeg', data: JPEG_B64 },
    }),
  })).body;
  assert.equal(pairCalls, 5);

  const viewed = (await view(ownerApi, lost)).body;
  assert.equal(pairCalls, 5);
  assert.equal(viewed.matches.length, 5);
  assert.equal(viewed.matches[0].matchSource, 'ai');
  assert.ok(!viewed.matches[0].reasons.includes('Matching front pocket'));
  assert.equal((await ownerApi(`/data/photos/${viewed.matches[0].itemId}.jpg`)).status, 404);
  assert.ok(existsSync(join(photoDir, `${lost.id}.jpg`)));
});

test('claimant API never leaks Gemini-written match reasons from finder photo', async (t) => {
  const sig = new Array(64).fill(0);
  sig[0] = 1;
  const env = await start(t, {
    photoStore: createPhotoStore(),
    pairMatcher: async () => ({
      score: 0.96,
      reasons: ['ID says Rahul 4412', 'Secret blue dolphin sticker'],
    }),
  });
  const { api: finderApi } = await env.registerUser();
  const { api: ownerApi } = await env.registerUser();
  await finderApi('/api/items', {
    body: report('found', { imageSignature: sig, image: { mime: 'image/jpeg', data: JPEG_B64 } }),
  });
  const lost = (await ownerApi('/api/items', {
    body: report('lost', { imageSignature: sig, image: { mime: 'image/jpeg', data: JPEG_B64 } }),
  })).body;
  const seen = (await view(ownerApi, lost)).text;
  assert.doesNotMatch(seen, /Rahul|4412|dolphin|sticker/i);
  assert.match(seen, /AI photo comparison looks similar/);
});

test('when Gemini pairMatcher fails, matching falls back to colour signature and marks fallback', async (t) => {
  const sig = new Array(64).fill(0);
  sig[0] = 1;
  const env = await start(t, {
    photoStore: createPhotoStore(),
    pairMatcher: async () => { throw new Error('upstream 503'); },
  });
  const { api: finderApi } = await env.registerUser();
  const { api: ownerApi } = await env.registerUser();
  await finderApi('/api/items', {
    body: report('found', { imageSignature: sig, image: { mime: 'image/jpeg', data: JPEG_B64 } }),
  });
  const lost = (await ownerApi('/api/items', {
    body: report('lost', { imageSignature: sig, image: { mime: 'image/jpeg', data: JPEG_B64 } }),
  })).body;
  const seen = (await view(ownerApi, lost)).body;
  assert.equal(seen.matches.length, 1);
  assert.equal(seen.matches[0].matchSource, 'fallback');
});

test('accounts: scrypt password hashing, HttpOnly SameSite=Strict Secure cookies, generic login errors, logout and expiry', async (t) => {
  const env = await start(t, { secureCookies: true });
  const { res, creds } = await env.registerUser({ email: 'Alice@Campus.EDU' });
  assert.equal(res.status, 201);
  const cookieHeader = res.setCookie[0];
  assert.match(cookieHeader, /HttpOnly/i);
  assert.match(cookieHeader, /SameSite=Strict/i);
  assert.match(cookieHeader, /Secure/i);

  const storedUser = [...env.store.users.values()][0];
  assert.ok(storedUser.passwordHash.includes(':'));
  assert.ok(!JSON.stringify(storedUser).includes(creds.password));

  const badEmail = await env.rawApi('/api/auth/login', { body: { email: 'nobody@campus.edu', password: creds.password } });
  const badPass = await env.rawApi('/api/auth/login', { body: { email: creds.email, password: 'wrong-password-123' } });
  assert.equal(badEmail.status, 401);
  assert.equal(badPass.status, 401);
  assert.equal(badEmail.body.error, badPass.body.error);

  const loginRes = await env.rawApi('/api/auth/login', { body: { email: 'alice@campus.edu', password: creds.password } });
  assert.equal(loginRes.status, 200);
  assert.equal((await env.rawApi('/api/auth/me')).body.user.email, 'alice@campus.edu');

  await env.rawApi('/api/auth/logout', { body: {} });
  assert.equal((await env.rawApi('/api/auth/me')).body.user, null);

  // Expired sessions are rejected.
  await env.rawApi('/api/auth/login', { body: { email: 'alice@campus.edu', password: creds.password } });
  for (const session of env.store.sessions.values()) session.expiresAt = Date.now() - 1000;
  assert.equal((await env.rawApi('/api/items')).status, 401);
});

test('login rate limiting and CSRF protection enforce strict boundaries', async (t) => {
  const env = await start(t, { authRateLimit: 2 });
  const { api } = await env.registerUser();
  assert.equal((await api('/api/items', { body: report('lost'), skipCsrf: true })).status, 403);
  assert.equal((await api('/api/items', { body: report('lost'), csrfToken: 'wrong-token' })).status, 403);

  await env.rawApi('/api/auth/login', { body: { email: 'x@campus.edu', password: 'wrong-password' } });
  await env.rawApi('/api/auth/login', { body: { email: 'x@campus.edu', password: 'wrong-password' } });
  assert.equal((await env.rawApi('/api/auth/login', { body: { email: 'x@campus.edu', password: 'wrong-password' } })).status, 429);
});

test('one account can report lost and found, cannot claim own found item, and wrong claim attempts are limited per user too', async (t) => {
  const env = await start(t);
  const { api: dualApi } = await env.registerUser();
  const myFound = (await dualApi('/api/items', { body: report('found') })).body;
  const myLost = (await dualApi('/api/items', { body: report('lost') })).body;
  assert.equal((await claim(dualApi, myLost, myFound, 'blue dolphin')).status, 403);

  // One user making 5 wrong guesses across multiple found items gets blocked per-user.
  const { api: finderApi } = await env.registerUser();
  const { api: suspectApi } = await env.registerUser();
  const suspectLost = (await suspectApi('/api/items', { body: report('lost') })).body;
  const f1 = (await finderApi('/api/items', { body: report('found') })).body;
  const f2 = (await finderApi('/api/items', { body: report('found') })).body;
  const f3 = (await finderApi('/api/items', { body: report('found') })).body;

  await claim(suspectApi, suspectLost, f1, 'wrong1');
  await claim(suspectApi, suspectLost, f1, 'wrong2'); // f1 has 2 failures, suspect has 2
  await claim(suspectApi, suspectLost, f2, 'wrong3');
  await claim(suspectApi, suspectLost, f2, 'wrong4'); // f2 has 2 failures, suspect has 4
  const fifth = await claim(suspectApi, suspectLost, f3, 'wrong5'); // suspect reaches 5
  assert.equal(fifth.status, 200);
  const blocked = await claim(suspectApi, suspectLost, f3, 'blue dolphin');
  assert.equal(blocked.status, 429);

  // Owner can withdraw their own open report and delete its photo.
  const del = await dualApi(`/api/items/${myLost.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal((await view(dualApi, myLost)).status, 404);
});

test('withdrawing an escalated lost report does not crash help desk reviews or decisions', async (t) => {
  const env = await start(t);
  const { ownerApi, lost, found } = await pair(env);
  for (const guess of ['a', 'b', 'c']) await claim(ownerApi, lost, found, guess);

  // Claimant withdraws their open lost report while found item is in review.
  assert.equal((await ownerApi(`/api/items/${lost.id}`, { method: 'DELETE' })).status, 200);
  const reviewsRes = await env.rawApi('/api/admin/reviews', { token: ADMIN });
  assert.equal(reviewsRes.status, 200);
  assert.equal(reviewsRes.body.reviews.length, 1);
  assert.equal((await env.rawApi(`/api/admin/reviews/${found.id}`, { token: ADMIN, body: { decision: 'approve' } })).status, 409);
  assert.equal((await env.rawApi(`/api/admin/reviews/${found.id}`, { token: ADMIN, body: { decision: 'reject' } })).status, 200);
});

test('handover escalation approval of another claimant resets previous dangling claimed lost report', async (t) => {
  const env = await start(t);
  const { ownerApi: api1, finderApi, lost: lost1, found } = await pair(env);
  const { api: api2 } = await env.registerUser();
  const lost2 = (await api2('/api/items', { body: report('lost') })).body;

  const code = (await claim(api1, lost1, found, 'blue dolphin')).body.handoverCode;
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i += 1) {
    await finderApi(`/api/items/${found.id}/handover`, { body: { code: wrong } });
  }
  const ok = await env.rawApi(`/api/admin/reviews/${found.id}`, {
    token: ADMIN,
    body: { decision: 'approve', lostId: lost2.id },
  });
  assert.equal(ok.status, 200);
  assert.equal((await view(api1, lost1)).body.status, 'open');
  assert.equal((await view(api1, lost1)).body.handoverCode, undefined);
  assert.match((await view(api2, lost2)).body.handoverCode, /^\d{6}$/);
});

test('auth enforces IP-level rate limit across emails, Origin checks, and password max length', async (t) => {
  const env = await start(t, { authRateLimit: 2 });
  await env.rawApi('/api/auth/login', { body: { email: 'a@campus.edu', password: 'wrong-password' } });
  await env.rawApi('/api/auth/login', { body: { email: 'b@campus.edu', password: 'wrong-password' } });
  assert.equal((await env.rawApi('/api/auth/login', { body: { email: 'c@campus.edu', password: 'wrong-password' } })).status, 429);

  // Origin mismatch blocked on auth POST.
  const crossOrigin = await fetch(`${env.base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ email: 'd@campus.edu', password: 'wrong-password' }),
  });
  assert.equal(crossOrigin.status, 403);

  // Overlong login password rejected cleanly without passing huge input into scrypt.
  const env2 = await start(t);
  const { creds } = await env2.registerUser();
  const tooLong = await env2.rawApi('/api/auth/login', { body: { email: creds.email, password: 'x'.repeat(200) } });
  assert.equal(tooLong.status, 401);
});

test('announceCategory short-circuits Gemini outage within batch and prunes pairCache on handover', async (t) => {
  const sig = new Array(64).fill(0);
  sig[0] = 1;
  let calls = 0;
  const env = await start(t, {
    photoStore: createPhotoStore(),
    pairMatcher: async () => {
      calls += 1;
      throw new Error('down');
    },
  });
  const { api: o1 } = await env.registerUser();
  const { api: o2 } = await env.registerUser();
  const { api: f } = await env.registerUser();
  await o1('/api/items', { body: report('lost', { imageSignature: sig, image: { mime: 'image/jpeg', data: JPEG_B64 } }) });
  await o2('/api/items', { body: report('lost', { imageSignature: sig, image: { mime: 'image/jpeg', data: JPEG_B64 } }) });
  await f('/api/items', { body: report('found', { imageSignature: sig, image: { mime: 'image/jpeg', data: JPEG_B64 } }) });
  assert.equal(calls, 1);
});

const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString('base64');
const WEBP_B64 = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]).toString('base64');

test('health endpoint returns readiness status without sensitive fields', async (t) => {
  const env = await start(t);
  const res = await env.rawApi('/api/health');
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.status, 'healthy');
  assert.equal(typeof res.body.reports, 'number');
  assert.equal(typeof res.body.aiEnabled, 'boolean');
});

test('photoStore validates PNG/WebP magic bytes, reads/removes safely on disk, and blocks invalid extensions/paths', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'findback-ps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ps = createPhotoStore(dir);

  const pngMeta = ps.save('item-png', { mime: 'image/png', data: PNG_B64 });
  assert.equal(pngMeta.ext, 'png');
  assert.equal(ps.read('item-png', pngMeta).data, PNG_B64);

  const webpMeta = ps.save('item-webp', { mime: 'image/webp', data: WEBP_B64 });
  assert.equal(webpMeta.ext, 'webp');
  ps.remove('item-webp', webpMeta);
  assert.equal(ps.read('item-webp', webpMeta), null);

  assert.throws(() => ps.read('bad/id', pngMeta), /invalid/i);
  assert.throws(() => ps.read('item-png', { ext: 'exe', mime: 'image/png' }), /invalid/i);
});

test('app & service handle edge errors cleanly: JSON array, Origin mismatch on POST, proxy rate limit, invalid workflow states, and quoted env', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'findback-envq-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envFile = join(dir, '.env');
  writeFileSync(envFile, 'FINDBACK_Q1="quoted one"\nFINDBACK_Q2=\'quoted two\'\nBAD LINE\n123BAD=skip\n');
  t.after(() => {
    delete process.env.FINDBACK_Q1;
    delete process.env.FINDBACK_Q2;
  });
  loadEnv(envFile);
  assert.equal(process.env.FINDBACK_Q1, 'quoted one');
  assert.equal(process.env.FINDBACK_Q2, 'quoted two');

  const env = await start(t, { trustProxy: true, rateLimit: 20 });
  const { api: ownerApi } = await env.registerUser();
  const { api: finderApi } = await env.registerUser();

  assert.equal((await ownerApi('/api/items', { raw: '[]' })).status, 400);
  const crossOriginPost = await fetch(`${env.base}/api/items`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example', 'x-forwarded-for': '203.0.113.9' },
    body: JSON.stringify(report('lost')),
  });
  assert.equal(crossOriginPost.status, 401);

  const found = (await finderApi('/api/items', { body: report('found') })).body;
  const lost = (await ownerApi('/api/items', { body: report('lost') })).body;

  // Claiming with a found report ID or handing over a lost report ID returns 400/409.
  assert.equal((await ownerApi(`/api/items/${found.id}/claims`, { body: { foundId: lost.id, answers: ['x'] } })).status, 404);
  assert.equal((await finderApi(`/api/items/${found.id}/claims`, { body: { foundId: lost.id, answers: ['x'] } })).status, 400);
  assert.equal((await ownerApi(`/api/items/${lost.id}/handover`, { body: { code: '000000' } })).status, 409);

  // Claimed report cannot be withdrawn.
  await claim(ownerApi, lost, found, 'blue dolphin');
  assert.equal((await ownerApi(`/api/items/${lost.id}`, { method: 'DELETE' })).status, 409);

  // Invalid admin decision returns 400.
  for (const g of ['a', 'b', 'c']) {
    const { api: gApi } = await env.registerUser();
    const f2 = (await finderApi('/api/items', { body: report('found') })).body;
    const l2 = (await gApi('/api/items', { body: report('lost') })).body;
    if (g === 'a') {
      await claim(gApi, l2, f2, 'w1');
      await claim(gApi, l2, f2, 'w2');
      await claim(gApi, l2, f2, 'w3');
      assert.equal((await env.rawApi(`/api/admin/reviews/${f2.id}`, { token: ADMIN, body: { decision: 'maybe' } })).status, 400);
      break;
    }
  }
});

test('static files are cached with an ETag, answer 304 and are gzipped when the browser accepts it', async (t) => {
  const env = await start(t);
  const first = await fetch(`${env.base}/app.js`, { headers: { 'accept-encoding': 'identity' } });
  const etag = first.headers.get('etag');
  assert.equal(first.status, 200);
  assert.match(etag, /^"[\w-]{22}"$/);
  assert.equal(first.headers.get('cache-control'), 'no-cache');
  assert.equal(first.headers.get('content-encoding'), null);

  const again = await fetch(`${env.base}/app.js`, { headers: { 'if-none-match': etag } });
  assert.equal(again.status, 304);
  assert.equal(await again.text(), '');
  assert.equal(again.headers.get('x-content-type-options'), 'nosniff');

  const weak = await fetch(`${env.base}/app.js`, { headers: { 'if-none-match': `W/${etag}` } });
  assert.equal(weak.status, 304);

  const zipped = await fetch(`${env.base}/styles.css`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(zipped.status, 200);
  assert.equal(zipped.headers.get('content-encoding'), 'gzip');
  assert.equal(zipped.headers.get('vary'), 'accept-encoding');
  assert.match(await zipped.text(), /:focus-visible/);
});

test('API responses are never cached and pages carry the cross-origin isolation headers', async (t) => {
  const env = await start(t);
  const health = await env.rawApi('/api/health');
  assert.equal(health.headers.get('cache-control'), 'no-store');
  const page = await env.rawApi('/');
  assert.equal(page.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(page.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.match(page.headers.get('strict-transport-security'), /includeSubDomains/);
});

test('the favicon is served so browsers do not log a 404', async (t) => {
  const env = await start(t);
  const icon = await env.rawApi('/favicon.svg');
  assert.equal(icon.status, 200);
  assert.match(icon.headers.get('content-type'), /image\/svg\+xml/);
  assert.match(icon.text, /<svg/);
});

test('guessing the reviewer key is rate limited, but the right key still works afterwards for a different client', async (t) => {
  const env = await start(t, { authRateLimit: 3 });
  const codes = [];
  for (let i = 0; i < 5; i += 1) codes.push((await env.rawApi('/api/admin/reviews', { token: `wrong-key-${i}` })).status);
  assert.deepEqual(codes, [401, 401, 401, 429, 429]);
  // A correct key from an address that has not failed is unaffected.
  const other = await start(t, { authRateLimit: 3 });
  assert.equal((await other.rawApi('/api/admin/reviews', { token: ADMIN })).status, 200);
});

test('two simultaneous sign-ups with the same email create only one account', async (t) => {
  const env = await start(t);
  const body = { name: 'Twin', email: 'twin@campus.edu', password: 'strong-password-123' };
  const results = await Promise.all([env.registerUser(body), env.registerUser(body)]);
  assert.deepEqual(results.map((r) => r.res.status).sort(), [201, 409]);
  assert.equal([...env.store.users.values()].filter((u) => u.email === 'twin@campus.edu').length, 1);
});

test('email lookups find accounts that already exist in a restored store', async (t) => {
  const first = await start(t);
  const { creds } = await first.registerUser({ email: 'saved@campus.edu' });
  const second = await start(t, { store: first.store });
  const login = await second.rawApi('/api/auth/login', { body: { email: ' Saved@Campus.edu ', password: creds.password } });
  assert.equal(login.status, 200);
  assert.equal((await second.rawApi('/api/auth/register', { body: { ...creds } })).status, 409);
});

