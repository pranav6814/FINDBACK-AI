import test from 'node:test';
import assert from 'node:assert/strict';
import { analyseItem } from '../src/agents/intake.js';
import { scoreMatch, findMatches } from '../src/agents/matching.js';
import { sealChallenges, checkAnswers } from '../src/agents/verification.js';

const HOUR = 3_600_000;
const T = Date.parse('2026-12-01T10:00:00Z');
const item = (over = {}) => ({
  id: 'x', category: 'bag', location: 'library', occurredAt: T,
  tokens: ['black', 'backpack', 'wildcraft'], imageSignature: null, ...over,
});

test('intake extracts meaningful tokens and drops filler words', async () => {
  const out = await analyseItem({ title: 'My Black Backpack', description: 'I lost the bag with a red keychain' });
  assert.deepEqual(out.tokens.sort(), ['backpack', 'bag', 'black', 'keychain', 'red']);
});

test('intake merges vision attributes when a vision model is available', async () => {
  const vision = async () => ['Wildcraft', 'zipper'];
  const out = await analyseItem({ title: 'bag', description: '', image: { mime: 'image/jpeg', data: 'AA==' } }, vision);
  assert.ok(out.tokens.includes('wildcraft'));
  assert.equal(out.usedVision, true);
});

test('intake still works when the vision model fails', async () => {
  const vision = async () => { throw new Error('quota'); };
  const out = await analyseItem({ title: 'blue bottle', description: '', image: { mime: 'image/jpeg', data: 'AA==' } }, vision);
  assert.deepEqual(out.tokens, ['blue', 'bottle']);
  assert.equal(out.usedVision, false);
});

test('similar items nearby score high and explain why', () => {
  const result = scoreMatch(item(), item({ occurredAt: T + HOUR }));
  assert.ok(result.score >= 0.8, String(result.score));
  assert.ok(result.reasons.length > 0);
});

test('different category is never a match', () => {
  assert.equal(scoreMatch(item(), item({ category: 'phone' })), null);
});

test('item found well before it was lost is never a match', () => {
  assert.equal(scoreMatch(item(), item({ occurredAt: T - 24 * HOUR })), null);
});

test('a different image lowers the score', () => {
  const a = [1, 0, 0, 0];
  const same = scoreMatch(item({ imageSignature: a }), item({ imageSignature: a }));
  const diff = scoreMatch(item({ imageSignature: a }), item({ imageSignature: [0, 0, 0, 1] }));
  assert.ok(same.score > diff.score);
});

test('findMatches ranks best first and drops weak candidates', () => {
  const found = [
    item({ id: 'wrong-cat', category: 'phone' }),
    item({ id: 'weak', tokens: ['green'], location: 'sports', occurredAt: T + 500 * HOUR }),
    item({ id: 'ok', tokens: ['black'] }),
    item({ id: 'best' }),
  ];
  const ranked = findMatches(item(), found);
  assert.deepEqual(ranked.map((m) => m.itemId), ['best', 'ok']);
  assert.ok(ranked.every((m) => typeof m.score === 'number' && Array.isArray(m.reasons)));
});

test('visual pair score carries most weight when both photos exist even with different descriptions', () => {
  const lost = item({ tokens: ['dark', 'rucksack'], location: 'library' });
  const found = item({ tokens: ['navy', 'satchel'], location: 'canteen', occurredAt: T + HOUR });
  const withoutVisual = scoreMatch(lost, found);
  assert.ok(!withoutVisual || withoutVisual.score < 0.5);

  const withVisual = scoreMatch(lost, found, { score: 0.92, reasons: ['Matching logo stitch'] });
  assert.ok(withVisual.score >= 0.7, String(withVisual.score));
  assert.equal(withVisual.matchSource, 'ai');
  assert.ok(!withVisual.reasons.includes('Matching logo stitch'));
  assert.ok(withVisual.reasons.some((r) => /photo comparison/i.test(r)));
});

test('Gemini-written match reasons never reach claimants even with a leaking model output', () => {
  const lost = item({ tokens: ['bag'] });
  const found = item({ tokens: ['bag'], occurredAt: T + HOUR });
  const scored = scoreMatch(lost, found, {
    score: 0.95,
    reasons: ['Name tag reads Alice 9981', 'Yellow Pikachu keychain inside pocket'],
  });
  const joined = scored.reasons.join(' ');
  assert.doesNotMatch(joined, /Alice|9981|Pikachu|pocket/i);
  assert.ok(scored.reasons.includes('AI photo comparison looks similar'));
});

test('both photos without AI visual match clearly report fallback mode', () => {
  const sig = [1, 0, 0, 0];
  const res = scoreMatch(
    item({ imageSignature: sig, hasPhoto: true }),
    item({ imageSignature: sig, hasPhoto: true, occurredAt: T + HOUR }),
  );
  assert.equal(res.matchSource, 'fallback');
  assert.ok(res.reasons.some((r) => /fallback/i.test(r)));
});

const sealed = sealChallenges([
  { question: 'What sticker is on it?', answer: 'A yellow Pikachu' },
  { question: 'What is inside?', answer: 'physics notebook' },
]);

test('sealed challenges never keep the plain answer', () => {
  assert.ok(!JSON.stringify(sealed).toLowerCase().includes('pikachu'));
});

test('correct answers pass despite case, order and filler words', () => {
  assert.equal(checkAnswers(sealed, ['pikachu, yellow', 'the Physics notebook']), true);
});

test('one wrong answer fails the whole check', () => {
  assert.equal(checkAnswers(sealed, ['pikachu yellow', 'maths book']), false);
});

test('dumping every possible word does not pass', () => {
  const stuffed = 'red blue green yellow black pikachu mickey batman doraemon star heart';
  assert.equal(checkAnswers(sealed, [stuffed, 'physics notebook']), false);
});

test('missing answers fail', () => {
  assert.equal(checkAnswers(sealed, []), false);
});

test('two guesses for a one-word answer do not pass', () => {
  const one = sealChallenges([{ question: 'Colour?', answer: 'blue' }]);
  assert.equal(checkAnswers(one, ['black blue']), false);
});

test('"one" is a usable answer', () => {
  assert.equal(checkAnswers(sealChallenges([{ question: 'How many keys?', answer: 'one' }]), ['one']), true);
});

test('verification forgives plurals and number words while still blocking stuffing', () => {
  const pluralChallenge = sealChallenges([{ question: 'What is inside?', answer: 'three keys and two boxes' }]);
  assert.equal(checkAnswers(pluralChallenge, ['3 key and 2 box']), true);

  const digitChallenge = sealChallenges([{ question: 'How many notebooks?', answer: '4 notebooks' }]);
  assert.equal(checkAnswers(digitChallenge, ['four notebook']), true);

  const storyChallenge = sealChallenges([{ question: 'Sticker?', answer: 'stories' }]);
  assert.equal(checkAnswers(storyChallenge, ['story']), true);

  // Stuffing multiple numbers or words must still fail.
  assert.equal(checkAnswers(digitChallenge, ['1 2 3 4 5 notebook']), false);
});
