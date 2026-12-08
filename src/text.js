const STOP_WORDS = new Set(
  'a an and are at be been but by for found from has have i in is it its lost me my near of on or our some that the this to was were with very please'.split(' '),
);

const NUMBER_WORDS = new Map([
  ['zero', '0'], ['one', '1'], ['two', '2'], ['three', '3'], ['four', '4'],
  ['five', '5'], ['six', '6'], ['seven', '7'], ['eight', '8'], ['nine', '9'],
  ['ten', '10'], ['eleven', '11'], ['twelve', '12'], ['thirteen', '13'], ['fourteen', '14'],
  ['fifteen', '15'], ['sixteen', '16'], ['seventeen', '17'], ['eighteen', '18'], ['nineteen', '19'],
  ['twenty', '20'],
]);

/** Lower-cased, de-duplicated, meaningful words of a free-text string. */
export function tokenise(text) {
  const words = String(text).toLowerCase().normalize('NFKC').match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return [...new Set(words.filter((word) => !STOP_WORDS.has(word)))];
}

/** Canonicalises a token for deterministic ownership checks (number words and simple English plurals). */
export function normaliseAnswerToken(word) {
  if (NUMBER_WORDS.has(word)) return NUMBER_WORDS.get(word);
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(?:ch|sh|x|z|s)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us')) return word.slice(0, -1);
  return word;
}

/** Canonicalised, de-duplicated tokens used by deterministic verification. */
export function answerTokens(text) {
  return [...new Set(tokenise(text).map(normaliseAnswerToken))];
}
