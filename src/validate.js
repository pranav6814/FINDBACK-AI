import { CATEGORIES, LOCATIONS } from './locations.js';
import { HttpError } from './errors.js';
import { tokenise } from './text.js';

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_IMAGE_CHARS = 2_800_000;
const MAX_AGE = 90 * 24 * 3_600_000;
export const SIGNATURE_SIZE = 64;

const fail = (message) => {
  throw new HttpError(400, message);
};

export function text(value, name, max, { optional = false } = {}) {
  const clean = typeof value === 'string' ? value.trim() : '';
  if (!clean && !optional) fail(`${name} is required.`);
  if (clean.length > max) fail(`${name} must be ${max} characters or fewer.`);
  return clean;
}

const choice = (value, table, name) => (Object.hasOwn(table, value) ? value : fail(`Choose a valid ${name}.`));

function when(value) {
  const time = Date.parse(value);
  const now = Date.now();
  if (!(time <= now + 60_000 && time >= now - MAX_AGE)) fail('Date and time must be within the last 90 days.');
  return time;
}

function signature(value) {
  if (value == null) return null;
  const valid = Array.isArray(value) && value.length === SIGNATURE_SIZE && value.every((n) => Number.isFinite(n) && n >= 0);
  const total = valid ? value.reduce((a, b) => a + b, 0) : 0;
  if (!(total > 0 && Number.isFinite(total))) fail('The photo signature is invalid.');
  return value.map((n) => n / total);
}

function photo(value) {
  if (value == null) return null;
  const { mime, data } = value;
  const valid = IMAGE_TYPES.has(mime) && typeof data === 'string' && data.length <= MAX_IMAGE_CHARS && /^[A-Za-z0-9+/]+=*$/.test(data);
  return valid ? { mime, data } : fail('Use a JPEG, PNG or WebP photo under 2 MB.');
}

function challenges(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 3) fail('Add 1 to 3 ownership questions.');
  return value.map((entry) => {
    const question = text(entry?.question, 'Question', 150);
    const answer = text(entry?.answer, 'Answer', 100);
    if (!tokenise(answer).length) fail('Each answer needs at least one meaningful word.');
    return { question, answer };
  });
}

/** Validates a lost or found report at the trust boundary. */
export function parseReport(body) {
  const type = body.type === 'lost' || body.type === 'found' ? body.type : fail('Report type must be lost or found.');
  return {
    type,
    category: choice(body.category, CATEGORIES, 'category'),
    location: choice(body.location, LOCATIONS, 'location'),
    title: text(body.title, 'Item name', 80),
    description: text(body.description, 'Description', 500, { optional: true }),
    occurredAt: when(body.occurredAt),
    imageSignature: signature(body.imageSignature),
    image: photo(body.image),
    challenges: type === 'found' ? challenges(body.challenges) : [],
  };
}
