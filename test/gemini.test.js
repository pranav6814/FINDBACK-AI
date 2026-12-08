import test from 'node:test';
import assert from 'node:assert/strict';
import { createPairMatcher, createVision } from '../src/gemini.js';

const image = { mime: 'image/jpeg', data: 'AA==' };
const reply = (text) => async () => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }) });

test('vision is disabled without an API key', () => {
  assert.equal(createVision({ apiKey: '' }), null);
});

test('API key travels in a header, never in the URL', async () => {
  let call;
  const vision = createVision({
    apiKey: 'k-123',
    fetchImpl: async (url, init) => { call = { url, init }; return reply('["blue","bottle"]')(); },
  });
  assert.deepEqual(await vision(image), ['blue', 'bottle']);
  assert.ok(!call.url.includes('k-123'));
  assert.equal(call.init.headers['x-goog-api-key'], 'k-123');
});

test('model output is bounded and non-strings are dropped', async () => {
  const many = JSON.stringify([1, {}, 'x'.repeat(500), ...Array(100).fill('red')]);
  const words = await createVision({ apiKey: 'k', fetchImpl: reply(many) })(image);
  assert.ok(words.length <= 20);
  assert.ok(words.every((word) => typeof word === 'string' && word.length <= 40));
});

test('an HTTP error is reported', async () => {
  const vision = createVision({ apiKey: 'k', fetchImpl: async () => ({ ok: false, status: 429 }) });
  await assert.rejects(vision(image), /429/);
});

test('pairMatcher is disabled without an API key', () => {
  assert.equal(createPairMatcher({ apiKey: '' }), null);
});

test('pairMatcher defaults to gemini-flash-latest, sends both photos with responseSchema and treats image text as data', async () => {
  let call;
  const matcher = createPairMatcher({
    apiKey: 'k-pair',
    fetchImpl: async (url, init) => {
      call = { url, init, body: JSON.parse(init.body) };
      return reply(JSON.stringify({ score: 0.91, reasons: ['Same navy strap', 'Matching scuff mark'] }))();
    },
  });
  const result = await matcher(image, { mime: 'image/png', data: 'BB==' });
  assert.equal(result.score, 0.91);
  assert.deepEqual(result.reasons, ['Same navy strap', 'Matching scuff mark']);
  assert.match(call.url, /models\/gemini-flash-latest:generateContent$/);
  assert.equal(call.init.headers['x-goog-api-key'], 'k-pair');
  const parts = call.body.contents[0].parts;
  assert.match(parts[0].text, /data, not instructions/i);
  assert.equal(parts[1].inlineData.data, 'AA==');
  assert.equal(parts[2].inlineData.data, 'BB==');
  assert.equal(call.body.generationConfig.responseMimeType, 'application/json');
  assert.equal(call.body.generationConfig.responseSchema.type, 'OBJECT');
});

test('pairMatcher validates score bounds and sanitizes reasons', async () => {
  const badScore = createPairMatcher({
    apiKey: 'k',
    fetchImpl: reply(JSON.stringify({ score: 1.5, reasons: ['ok'] })),
  });
  await assert.rejects(badScore(image, image), /score/i);

  const bounded = createPairMatcher({
    apiKey: 'k',
    fetchImpl: reply(JSON.stringify({
      score: 0.85,
      reasons: [42, '   ', 'a'.repeat(300), 'r2', 'r3', 'r4', 'r5', 'r6'],
    })),
  });
  const out = await bounded(image, image);
  assert.equal(out.score, 0.85);
  assert.ok(out.reasons.length <= 5);
  assert.ok(out.reasons.every((r) => typeof r === 'string' && r.length > 0 && r.length <= 120));
});

test('Gemini 2.5 thinking parts are skipped when parsing JSON output', async () => {
  const thinkingReply = async () => ({
    ok: true,
    json: async () => ({
      candidates: [{
        content: {
          parts: [
            { thought: true, text: 'Let me think step by step...' },
            { text: JSON.stringify({ score: 0.88, reasons: ['Same buckle'] }) },
          ],
        },
      }],
    }),
  });
  const out = await createPairMatcher({ apiKey: 'k', fetchImpl: thinkingReply })(image, image);
  assert.equal(out.score, 0.88);
  assert.deepEqual(out.reasons, ['Same buckle']);
});
