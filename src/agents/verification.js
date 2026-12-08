import { createHmac, randomBytes } from 'node:crypto';
import { answerTokens } from '../text.js';

const digest = (salt, token) => createHmac('sha256', salt).update(token).digest('hex');

/** Stores the finder's secret answers as salted hashes, never as text. */
export function sealChallenges(challenges) {
  return challenges.map(({ question, answer }) => {
    const salt = randomBytes(16).toString('hex');
    return { question, salt, hashes: answerTokens(answer).map((token) => digest(salt, token)) };
  });
}

/**
 * Verification agent. Deliberately deterministic: a claimant's text is never sent
 * to a language model, so it cannot talk its way past the check.
 * Each answer needs most of the secret words, and most of its words must be right
 * (which stops someone listing every possible guess).
 */
export function checkAnswers(sealed, answers) {
  return sealed.every(({ salt, hashes }, i) => {
    const given = answerTokens(answers[i] ?? '');
    const secret = new Set(hashes);
    const hits = given.filter((token) => secret.has(digest(salt, token))).length;
    return hits > 0 && hits / secret.size >= 0.6 && hits / given.length > 0.5;
  });
}
