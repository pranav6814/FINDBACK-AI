import { join } from 'node:path';
import { createApp } from './app.js';
import { loadEnv } from './env.js';
import { createPairMatcher, createVision } from './gemini.js';
import { createPhotoStore } from './photoStore.js';
import { createStore } from './store.js';

loadEnv();

const {
  PORT = '8080',
  DATA_DIR = 'data',
  DATA_FILE = join(DATA_DIR, 'data.json'),
  ADMIN_TOKEN = '',
  GEMINI_API_KEY,
  GEMINI_MODEL,
  TRUST_PROXY,
  NODE_ENV,
} = process.env;

if (ADMIN_TOKEN && ADMIN_TOKEN.length < 16) throw new Error('ADMIN_TOKEN must be at least 16 characters.');

const server = createApp({
  store: createStore(DATA_FILE),
  photoStore: createPhotoStore(join(DATA_DIR, 'photos')),
  vision: createVision({ apiKey: GEMINI_API_KEY, model: GEMINI_MODEL || undefined }),
  pairMatcher: createPairMatcher({ apiKey: GEMINI_API_KEY, model: GEMINI_MODEL || undefined }),
  adminToken: ADMIN_TOKEN,
  trustProxy: TRUST_PROXY === '1',
  secureCookies: NODE_ENV === 'production',
});

if (!process.env.VERCEL) {
  server.listen(Number(PORT), () => console.log(`FindBack listening on http://localhost:${PORT}`));
}

export default (req, res) =>
  typeof server === 'function' ? server(req, res) : server.emit('request', req, res);
