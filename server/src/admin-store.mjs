import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const deriveHash = promisify(scrypt);
const dummySalt = randomBytes(16);
const dummyHash = Buffer.alloc(64);
export const sessionSeconds = 8 * 60 * 60;
export const defaultDatabasePath = fileURLToPath(new URL('../data/loja.sqlite', import.meta.url));

export function validCredentials(credentials) {
  if (!credentials || typeof credentials !== 'object' || Object.keys(credentials).length !== 2) return false;
  const { username, password } = credentials;
  return typeof username === 'string' && username.trim().length > 0 && username.length <= 128
    && !/[\u0000-\u001f\u007f]/u.test(username)
    && typeof password === 'string' && password.trim().length > 0 && password.length <= 1024;
}

function tokenHash(token) {
  return createHash('sha256').update(token).digest();
}

export function openAdminStore(path = defaultDatabasePath) {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS admin_accounts (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        username TEXT NOT NULL UNIQUE,
        password_hash BLOB NOT NULL,
        salt BLOB NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS admin_sessions (
        token_hash BLOB PRIMARY KEY,
        admin_id INTEGER NOT NULL REFERENCES admin_accounts(id),
        expires_at INTEGER NOT NULL
      ) STRICT;
    `);
  } catch (error) {
    db.close();
    throw error;
  }

  const readAccount = db.prepare('SELECT username, password_hash, salt FROM admin_accounts WHERE id = 1');
  const saveAccount = db.prepare(`
    INSERT INTO admin_accounts (id, username, password_hash, salt) VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET username = excluded.username, password_hash = excluded.password_hash, salt = excluded.salt
  `);
  const addSession = db.prepare(`
    INSERT INTO admin_sessions (token_hash, admin_id, expires_at)
    SELECT ?, id, ? FROM admin_accounts WHERE id = 1 AND salt = ?
  `);
  const deleteExpired = db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?');
  const findSession = db.prepare(`
    SELECT 1 FROM admin_sessions JOIN admin_accounts ON admin_accounts.id = admin_sessions.admin_id
    WHERE token_hash = ? AND expires_at > ?
  `);
  const deleteSession = db.prepare('DELETE FROM admin_sessions WHERE token_hash = ? AND expires_at > ?');

  return {
    async setAccount(credentials) {
      if (!validCredentials(credentials)) throw new Error('Informe um usuário e uma senha válidos.');
      const salt = randomBytes(16);
      const hash = await deriveHash(credentials.password, salt, 64);
      db.exec('BEGIN IMMEDIATE');
      try {
        saveAccount.run(credentials.username.trim(), hash, salt);
        db.exec('DELETE FROM admin_sessions; COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },

    async verifyCredentials({ username, password }) {
      const account = readAccount.get();
      const candidate = await deriveHash(password, account?.salt ?? dummySalt, 64);
      const matches = timingSafeEqual(candidate, account?.password_hash ?? dummyHash);
      return matches && account?.username === username.trim() ? account.salt : null;
    },

    createSession(salt, now) {
      const token = randomBytes(32).toString('base64url');
      deleteExpired.run(now);
      const { changes } = addSession.run(tokenHash(token), now + sessionSeconds * 1000, salt);
      return changes ? token : null;
    },

    hasSession(token, now) {
      return Boolean(token && findSession.get(tokenHash(token), now));
    },

    revokeSession(token, now) {
      return Boolean(token && deleteSession.run(tokenHash(token), now).changes);
    },

    close() {
      db.close();
    },
  };
}
