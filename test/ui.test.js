import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

test('UI HTML provides WCAG landmarks, skip link, live regions, auth, step form, and 5 native dialogs', () => {
  assert.match(html, /<a[^>]+class="skip"[^>]+href="#main"/);
  assert.match(html, /<main[^>]+id="main"/);
  assert.match(html, /<nav[^>]+aria-label=/);
  assert.match(html, /id="status"[^>]+role="status"/);
  assert.match(html, /id="error"[^>]+role="alert"/);
  assert.match(html, /id="auth"/);
  assert.match(html, /id="login-form"/);
  assert.match(html, /id="register-form"/);
  assert.match(html, /id="photo-preview"/);
  assert.match(html, /id="dashboard-summary"/);
  assert.match(html, /id="dashboard-filters"/);
  assert.doesNotMatch(html, /id="restore-form"/, 'legacy private-key restore form should be removed');

  for (const dialogId of ['dialog-match', 'dialog-handover', 'dialog-claim-failed', 'dialog-returned', 'dialog-confirm']) {
    assert.match(html, new RegExp(`<dialog[^>]+id="${dialogId}"`), `missing native dialog #${dialogId}`);
  }
  assert.match(html, /id="copy-handover-code"/);
});

test('UI HTML adheres to strict CSP and labelled controls', () => {
  assert.doesNotMatch(html, /<script(?![^>]+src=)[^>]*>/i, 'no inline scripts');
  assert.doesNotMatch(html, /\son\w+=/i, 'no inline event handlers');
  assert.doesNotMatch(html, /\sstyle=/i, 'no inline style attributes');

  const ids = [...html.matchAll(/<(?:input|select|textarea)\b[^>]*\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(ids.length >= 8);
  for (const id of ids) {
    assert.match(html, new RegExp(`<label[^>]+for="${id}"`), `missing label for #${id}`);
  }
});

test('UI JS avoids innerHTML sinks and uses showModal, focus restoration, CSRF and visibility-aware polling', () => {
  assert.doesNotMatch(js, /\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/);
  assert.match(js, /showModal\(/);
  assert.match(js, /x-csrf-token/i);
  assert.match(js, /visibilitychange/);
  assert.match(js, /navigator\.clipboard/);
  assert.match(js, /stepper/);
  assert.match(js, /lastReportsSnapshot/, 'polling should skip redundant DOM replacement');
  assert.match(js, /dialogStack/, 'nested/sequential dialogs should preserve focus stack');
});

test('UI CSS supports mobile-first layout, light/dark themes, 44px targets, focus-visible, and prefers-reduced-motion', () => {
  assert.match(css, /prefers-color-scheme:\s*dark/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /min-height:\s*44px/);
  assert.match(css, /scroll-behavior:\s*smooth/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
});

test('page head has an icon and theme colour, and tells people without JavaScript what to do', () => {
  assert.match(html, /<link[^>]+rel="icon"[^>]+href="\/favicon\.svg"/);
  assert.match(html, /<meta[^>]+name="theme-color"/);
  assert.match(html, /<noscript>[\s\S]*JavaScript[\s\S]*<\/noscript>/);
});

test('UI CSS keeps focus and borders visible in forced-colors (high contrast) mode', () => {
  assert.match(css, /forced-colors:\s*active/);
});
