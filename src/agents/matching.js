import { LOCATIONS } from '../locations.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CLOCK_SLACK = 2 * HOUR; // people rarely remember the exact time they lost something
const MAX_AGE = 30 * DAY;
const THRESHOLD = 0.5;
const WEIGHTS = { text: 0.45, location: 0.2, time: 0.15, image: 0.2 };
const VISUAL_WEIGHT = 0.7;
const FARTHEST = 600;

const dice = (a, b) => {
  const other = new Set(b);
  return (2 * a.filter((token) => other.has(token)).length) / (a.length + b.length || 1);
};

/** Histogram intersection of two normalised colour signatures. */
const imageSimilarity = (a, b) => a.reduce((sum, value, i) => sum + Math.min(value, b[i]), 0);

export const pairCacheKey = (lost, found) =>
  `${lost.id}:${found.id}:${lost.photoMeta?.digest ?? 'none'}:${found.photoMeta?.digest ?? 'none'}`;

export function isEligiblePair(lost, found) {
  if (lost.category !== found.category) return false;
  const delay = found.occurredAt - lost.occurredAt;
  return delay >= -CLOCK_SLACK && delay <= MAX_AGE;
}

/**
 * Matching agent: scores one lost report against one found report.
 * Returns null when the pair is impossible.
 * @param {object} lost
 * @param {object} found
 * @param {{score: number, reasons: string[]} | null} [visualMatch]
 */
export function scoreMatch(lost, found, visualMatch = null) {
  if (!isEligiblePair(lost, found)) return null;

  const delay = found.occurredAt - lost.occurredAt;
  const from = LOCATIONS[lost.location];
  const to = LOCATIONS[found.location];
  const metres = Math.hypot(from.x - to.x, from.y - to.y);
  const signals = {
    text: dice(lost.tokens, found.tokens),
    location: Math.max(0, 1 - metres / FARTHEST),
    time: Math.max(0, 1 - Math.max(0, delay) / (14 * DAY)),
  };
  if (lost.imageSignature && found.imageSignature) {
    signals.image = imageSimilarity(lost.imageSignature, found.imageSignature);
  }

  const names = Object.keys(signals);
  const total = names.reduce((sum, name) => sum + WEIGHTS[name], 0);
  const metaScore = names.reduce((sum, name) => sum + WEIGHTS[name] * signals[name], 0) / total;

  // Reasons never quote words from the finder's text: that would leak private details.
  const reasons = ['Same category'];
  if (signals.text >= 0.3) reasons.push('Descriptions are similar');
  if (metres <= 200) reasons.push('Reported close to where you lost it');
  if (delay <= 2 * DAY) reasons.push('Found soon after it went missing');

  if (visualMatch && typeof visualMatch.score === 'number') {
    const score = VISUAL_WEIGHT * visualMatch.score + (1 - VISUAL_WEIGHT) * metaScore;
    // Never surface model-written text to claimants: it could leak hidden details from the finder's photo.
    reasons.push(visualMatch.score >= 0.7 ? 'AI photo comparison looks similar' : 'AI photo comparison checked');
    return { score: Math.round(score * 100) / 100, reasons, matchSource: 'ai' };
  }

  if (signals.image >= 0.7) reasons.push('Photo colours look alike');
  const bothPhotos = Boolean(lost.hasPhoto && found.hasPhoto);
  if (bothPhotos) reasons.push('Fallback matching (colour, text, time & place)');
  return {
    score: Math.round(metaScore * 100) / 100,
    reasons,
    matchSource: bothPhotos ? 'fallback' : 'standard',
  };
}

/** Pre-filters eligible candidates with both photos and returns at most the top 5 for AI visual matching. */
export function selectTopCandidatesForVisual(lost, foundItems, limit = 5) {
  if (!lost.hasPhoto) return [];
  const eligible = [];
  for (const found of foundItems) {
    if (!found.hasPhoto) continue;
    const base = scoreMatch(lost, found);
    if (base) eligible.push({ found, score: base.score });
  }
  return eligible.sort((a, b) => b.score - a.score).slice(0, limit).map((entry) => entry.found);
}

/** Best candidates first, weak ones removed. Reads cached AI scores synchronously (never calls external APIs). */
export function findMatches(lost, foundItems, limit = 5, pairCache = null) {
  const candidates = [];
  for (const found of foundItems) {
    const cached = pairCache?.get(pairCacheKey(lost, found)) ?? null;
    const scored = scoreMatch(lost, found, cached);
    if (scored && scored.score >= THRESHOLD) candidates.push({ itemId: found.id, ...scored });
  }
  return candidates.sort((a, b) => b.score - a.score).slice(0, limit);
}
