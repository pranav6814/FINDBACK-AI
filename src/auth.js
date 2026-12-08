import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { HttpError } from './errors.js';
import { text } from './validate.js';

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const DUMMY_SALT = '00112233445566778899aabbccddeeff';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');

function scryptAsync(password, salt) {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (err, derived) => (err ? reject(err) : resolve(derived)));
  });
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt);
  return `${salt}:${derived.toString('hex')}`;
}

async function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || password.length > 128) {
    await scryptAsync('', DUMMY_SALT);
    return false;
  }
  const [salt, expectedHex] = String(storedHash ?? '').split(':');
  if (!salt || !expectedHex) {
    await scryptAsync(password, DUMMY_SALT);
    return false;
  }
  const actual = await scryptAsync(password, salt);
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function parseCookies(header) {
  const out = Object.create(null);
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    out[key] = val;
  }
  return out;
}

function normaliseEmail(value) {
  const clean = text(value, 'Email', 120).toLowerCase();
  if (!EMAIL_RE.test(clean)) throw new HttpError(400, 'Enter a valid email address.');
  return clean;
}

function validatePassword(value) {
  if (typeof value !== 'string' || value.length < 8 || value.length > 128) {
    throw new HttpError(400, 'Password must be 8 to 128 characters.');
  }
  return value;
}

/**
 * Cookie-session + scrypt password authentication with CSRF token validation.
 */
export function createAuth({ store, secureCookies = false }) {
  const { users, sessions } = store;
  // Email lookups stay O(1) however many accounts exist.
  const byEmail = new Map([...users.values()].map((user) => [user.email, user]));

  const cookieHeader = (sid, maxAgeSeconds) => {
    const parts = [
      `sid=${sid}`,
      'HttpOnly',
      'SameSite=Strict',
      'Path=/',
      `Max-Age=${maxAgeSeconds}`,
    ];
    if (secureCookies) parts.push('Secure');
    return parts.join('; ');
  };

  function startSession(user) {
    const now = Date.now();
    for (const [key, existing] of sessions) {
      if (existing.expiresAt <= now) sessions.delete(key);
    }
    const sid = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(sid);
    const csrfToken = randomBytes(24).toString('base64url');
    sessions.set(tokenHash, {
      userId: user.id,
      csrfToken,
      expiresAt: now + SESSION_TTL_MS,
    });
    store.save();
    return {
      user: { id: user.id, name: user.name, email: user.email },
      csrfToken,
      cookie: cookieHeader(sid, Math.floor(SESSION_TTL_MS / 1000)),
    };
  }

  return {
    async register(body) {
      const name = text(body?.name, 'Name', 80);
      const email = normaliseEmail(body?.email);
      const password = validatePassword(body?.password);
      const taken = () => new HttpError(409, 'An account with that email already exists.');
      if (byEmail.has(email)) throw taken();
      const passwordHash = await hashPassword(password);
      // Check again after the slow hash: two simultaneous sign-ups must not both succeed.
      if (byEmail.has(email)) throw taken();
      const user = {
        id: randomUUID(),
        name,
        email,
        passwordHash,
        claimFailures: 0,
        createdAt: Date.now(),
      };
      users.set(user.id, user);
      byEmail.set(email, user);
      return startSession(user);
    },

    async login(body) {
      const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
      const password = typeof body?.password === 'string' ? body.password : '';
      const found = byEmail.get(email) ?? null;
      const ok = await verifyPassword(password, found?.passwordHash);
      if (!found || !ok) throw new HttpError(401, 'Invalid email or password.');
      return startSession(found);
    },

    logout(req) {
      const sid = parseCookies(req.headers.cookie).sid;
      if (sid) {
        sessions.delete(sha256Hex(sid));
        store.save();
      }
      return { ok: true, cookie: cookieHeader('', 0) };
    },

    authenticate(req) {
      const sid = parseCookies(req.headers.cookie).sid;
      if (!sid) return null;
      const tokenHash = sha256Hex(sid);
      const session = sessions.get(tokenHash);
      if (!session) return null;
      if (session.expiresAt <= Date.now()) {
        sessions.delete(tokenHash);
        store.save();
        return null;
      }
      const user = users.get(session.userId);
      if (!user) return null;
      return {
        user: { id: user.id, name: user.name, email: user.email },
        csrfToken: session.csrfToken,
      };
    },

    requireCsrf(req, session) {
      const header = req.headers['x-csrf-token'];
      if (typeof header !== 'string' || !header) {
        throw new HttpError(403, 'Invalid or missing CSRF token.');
      }
      const a = createHash('sha256').update(header).digest();
      const b = createHash('sha256').update(session.csrfToken).digest();
      if (!timingSafeEqual(a, b)) throw new HttpError(403, 'Invalid or missing CSRF token.');

      const origin = req.headers.origin;
      const host = req.headers.host;
      if (origin && host) {
        try {
          if (new URL(origin).host !== host) throw new HttpError(403, 'Cross-origin request blocked.');
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw new HttpError(403, 'Invalid request origin.');
        }
      }
    },
  };
}
