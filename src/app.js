import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { createAuth } from './auth.js';
import { HttpError } from './errors.js';
import { CATEGORIES, LOCATIONS } from './locations.js';
import { createService, sameSecret } from './service.js';

const MAX_BODY = 3_000_000;
const WINDOW = 10 * 60_000;

/** Reads a public file once at start-up and prepares a gzip copy and an ETag for cheap repeat visits. */
const asset = (name, type) => {
  const body = readFileSync(new URL(`../public/${name}`, import.meta.url));
  const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`;
  return { type, body, gzip: gzipSync(body), etag };
};

const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    // Keep draining so the client receives the 413 instead of a reset connection.
    if (size <= MAX_BODY) chunks.push(chunk);
  }
  if (size > MAX_BODY) throw new HttpError(413, 'The request is too large. Use a smaller photo.');
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'The request is not valid JSON.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'The request must be a JSON object.');
  }
  return body;
}

function checkSameOrigin(req) {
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
}

/** Fixed-window limiter for write requests, keyed by client address. */
function createLimiter(limit) {
  const hits = new Map();
  let resetAt = Date.now() + WINDOW;
  return (key) => {
    if (Date.now() > resetAt) {
      hits.clear();
      resetAt = Date.now() + WINDOW;
    }
    hits.set(key, (hits.get(key) ?? 0) + 1);
    if (hits.get(key) > limit) throw new HttpError(429, 'Too many requests. Please try again in a few minutes.');
  };
}

export function createApp({
  store,
  vision = null,
  photoStore,
  pairMatcher = null,
  adminToken = '',
  rateLimit = 60,
  authRateLimit = 10,
  aiRateLimit = 20,
  trustProxy = false,
  secureCookies = false,
}) {
  const service = createService({ store, vision, photoStore, pairMatcher });
  const auth = createAuth({ store, secureCookies });
  const limit = createLimiter(rateLimit);
  const authLimit = createLimiter(authRateLimit);
  const aiLimit = createLimiter(aiRateLimit);
  const files = new Map([
    ['/', asset('index.html', 'text/html; charset=utf-8')],
    ['/app.js', asset('app.js', 'text/javascript; charset=utf-8')],
    ['/styles.css', asset('styles.css', 'text/css; charset=utf-8')],
    ['/favicon.svg', asset('favicon.svg', 'image/svg+xml')],
  ]);

  const requireAdmin = (token, clientKey) => {
    if (adminToken && sameSecret(token, adminToken)) return;
    // Failed attempts share the sign-in limit so the reviewer key cannot be guessed.
    authLimit(`admin:${clientKey}`);
    throw new HttpError(401, 'Reviewer key required.');
  };

  const requireUser = (req, checkCsrf = false) => {
    const session = auth.authenticate(req);
    if (!session) throw new HttpError(401, 'Please sign in first.');
    if (checkCsrf) auth.requireCsrf(req, session);
    return session;
  };

  const routes = [
    ['GET', /^\/api\/health$/, () => ({ ok: true, status: 'healthy', reports: store.items.size, aiEnabled: Boolean(pairMatcher) })],
    ['GET', /^\/api\/config$/, () => ({ categories: CATEGORIES, locations: LOCATIONS, aiEnabled: Boolean(pairMatcher) })],
    ['GET', /^\/api\/auth\/me$/, ({ req }) => {
      const session = auth.authenticate(req);
      return session ? { user: session.user, csrfToken: session.csrfToken } : { user: null };
    }],
    ['POST', /^\/api\/auth\/register$/, async ({ req, body, clientKey }) => {
      checkSameOrigin(req);
      authLimit(`auth-ip:${clientKey}`);
      const out = await auth.register(body);
      return { data: { user: out.user, csrfToken: out.csrfToken }, cookie: out.cookie };
    }, 201],
    ['POST', /^\/api\/auth\/login$/, async ({ req, body, clientKey }) => {
      checkSameOrigin(req);
      authLimit(`auth-ip:${clientKey}`);
      const emailKey = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (emailKey) authLimit(`login:${clientKey}:${emailKey}`);
      const out = await auth.login(body);
      return { data: { user: out.user, csrfToken: out.csrfToken }, cookie: out.cookie };
    }],
    ['POST', /^\/api\/auth\/logout$/, ({ req }) => {
      const session = auth.authenticate(req);
      if (session) auth.requireCsrf(req, session);
      const out = auth.logout(req);
      return { data: { ok: true }, cookie: out.cookie };
    }],
    ['GET', /^\/api\/items$/, ({ req }) => ({ reports: service.listByOwner(requireUser(req).user.id) })],
    ['POST', /^\/api\/items$/, ({ req, body, clientKey }) => {
      // Stricter limit on report creation (AI vision + matching path).
      aiLimit(clientKey);
      return service.createReport(body, requireUser(req, true).user.id);
    }, 201],
    ['GET', /^\/api\/items\/([\w-]+)$/, ({ id, req }) => service.view(id, requireUser(req).user.id)],
    ['DELETE', /^\/api\/items\/([\w-]+)$/, ({ id, req }) => service.removeReport(id, requireUser(req, true).user.id)],
    ['POST', /^\/api\/items\/([\w-]+)\/claims$/, ({ id, req, body }) => service.claim(id, requireUser(req, true).user.id, body)],
    ['POST', /^\/api\/items\/([\w-]+)\/handover$/, ({ id, req, body }) => service.handover(id, requireUser(req, true).user.id, body)],
    ['GET', /^\/api\/admin\/reviews$/, ({ token, clientKey }) => (requireAdmin(token, clientKey), { reviews: service.reviews() })],
    ['POST', /^\/api\/admin\/reviews\/([\w-]+)$/, async ({ id, token, body, clientKey }) => (requireAdmin(token, clientKey), await service.decide(id, body))],
  ];

  async function handle(req, res) {
    const send = (status, type, content, extraHeaders = {}) => {
      res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': type, 'cache-control': 'no-store', ...extraHeaders });
      res.end(content);
    };
    const json = (status, value, extraHeaders) =>
      send(status, 'application/json; charset=utf-8', JSON.stringify(value), extraHeaders);

    const sendStatic = (file) => {
      const headers = {
        ...SECURITY_HEADERS,
        'content-type': file.type,
        'cache-control': 'no-cache',
        etag: file.etag,
        vary: 'accept-encoding',
      };
      const seen = (req.headers['if-none-match'] ?? '').split(',').map((tag) => tag.trim().replace(/^W\//, ''));
      if (seen.includes(file.etag)) {
        res.writeHead(304, headers);
        return res.end();
      }
      if (/\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
        res.writeHead(200, { ...headers, 'content-encoding': 'gzip', 'content-length': file.gzip.length });
        return res.end(file.gzip);
      }
      res.writeHead(200, { ...headers, 'content-length': file.body.length });
      return res.end(file.body);
    };

    try {
      const path = req.url.split('?')[0];
      const file = req.method === 'GET' && files.get(path);
      if (file) return sendStatic(file);

      for (const [method, pattern, run, status = 200] of routes) {
        const found = req.method === method && pattern.exec(path);
        if (!found) continue;
        // The last forwarded address is the one added by our own proxy.
        const forwarded = trustProxy && req.headers['x-forwarded-for']?.split(',').at(-1).trim();
        const clientKey = forwarded || req.socket.remoteAddress;
        let body;
        if (method === 'POST' || method === 'DELETE') {
          limit(clientKey);
          body = method === 'POST' ? await readJson(req) : undefined;
        }
        const token = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
        const out = await run({ id: found[1], req, token, body, clientKey });
        if (out && typeof out === 'object' && 'cookie' in out && 'data' in out) {
          return json(status, out.data, { 'set-cookie': out.cookie });
        }
        return json(status, out);
      }
      return json(404, { error: 'Not found.' });
    } catch (error) {
      if (error instanceof HttpError) return json(error.status, { error: error.message });
      console.error(error);
      return json(500, { error: 'Something went wrong. Please try again.' });
    }
  }

  return createServer(handle);
}


// Vercel entry point: some deploy setups start from this file, so give it a handler export.
export default async function handler(req, res) {
  const { default: serve } = await import('./server.js');
  return serve(req, res);
}

