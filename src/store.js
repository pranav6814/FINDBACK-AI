import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * In-memory store for items, users, sessions and cached visual match scores with atomic JSON persistence.
 * @param {string} [file]
 */
export function createStore(file) {
  const raw = file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  const legacyItems = Array.isArray(raw) ? raw : raw?.items ?? [];
  const items = new Map(legacyItems.map((item) => [item.id, item]));
  const users = new Map((raw && !Array.isArray(raw) ? raw.users ?? [] : []).map((u) => [u.id, u]));
  const sessions = new Map((raw && !Array.isArray(raw) ? raw.sessions ?? [] : []).map((s) => [s.tokenHash, s]));
  const pairCache = new Map(raw && !Array.isArray(raw) ? raw.pairCache ?? [] : []);

  return {
    items,
    users,
    sessions,
    pairCache,
    save() {
      if (!file) return;
      mkdirSync(dirname(file), { recursive: true });
      const payload = JSON.stringify({
        items: [...items.values()],
        users: [...users.values()],
        sessions: [...sessions.entries()].map(([tokenHash, session]) => ({ tokenHash, ...session })),
        pairCache: [...pairCache.entries()],
      });
      writeFileSync(`${file}.tmp`, payload, { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    },
  };
}
