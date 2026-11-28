import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { validateProductPatch } from './admin-products.mjs';

const deriveHash = promisify(scrypt);
const dummySalt = randomBytes(16);
const dummyHash = Buffer.alloc(64);
const loginWindowMs = 15 * 60 * 1000;
const maxFailures = 5;
const clientDirectory = fileURLToPath(new URL('../../client/', import.meta.url));
const productColumns = `id, name, description, price_cents AS priceCents, image_url AS imageUrl, image_alt AS imageAlt,
  features, origin, status, created_at AS createdAt, updated_at AS updatedAt`;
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

function requirePrivatePath(base, path) {
  const fromClient = relative(base, path);
  if (!isAbsolute(fromClient) && fromClient.split(sep)[0] !== '..') {
    throw new Error('O banco deve ficar fora de client/.');
  }
}

export function openAdminStore(path = defaultDatabasePath) {
  if (path !== ':memory:') {
    path = resolve(path);
    requirePrivatePath(clientDirectory, path);
    const publicPath = realpathSync(clientDirectory);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    requirePrivatePath(publicPath, realpathSync(dirname(path)));
    if (lstatSync(path, { throwIfNoEntry: false })) requirePrivatePath(publicPath, realpathSync(path));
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
      CREATE TABLE IF NOT EXISTS admin_login_failures (
        address TEXT NOT NULL,
        failed_at INTEGER NOT NULL,
        blocked_until INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS admin_login_failures_address_time
        ON admin_login_failures (address, failed_at);
      CREATE TABLE IF NOT EXISTS products (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        price_cents INTEGER CHECK (price_cents >= 0),
        image_url TEXT,
        image_alt TEXT,
        features TEXT,
        origin TEXT NOT NULL CHECK (origin = 'proprio'),
        status TEXT NOT NULL CHECK (status IN ('ativo', 'inativo')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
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
  const activeSession = `
    SELECT 1 FROM admin_sessions JOIN admin_accounts ON admin_accounts.id = admin_sessions.admin_id
    WHERE token_hash = ? AND expires_at > ?
  `;
  const findSession = db.prepare(activeSession);
  const insertProduct = db.prepare(`
    INSERT INTO products (id, name, description, price_cents, image_url, image_alt, features, origin, status, created_at, updated_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, 'proprio', 'ativo', ?, ?
    WHERE EXISTS (${activeSession})
    RETURNING ${productColumns}
  `);
  const findProduct = db.prepare(`SELECT ${productColumns} FROM products WHERE id = ? AND origin = 'proprio'`);
  const ownProducts = db.prepare(`
    SELECT ${productColumns} FROM products WHERE origin = 'proprio' ORDER BY created_at DESC, rowid DESC
  `);
  const activeProducts = db.prepare(`
    SELECT ${productColumns} FROM products WHERE origin = 'proprio' AND status = 'ativo' ORDER BY created_at DESC, rowid DESC
  `);
  const findActiveProduct = db.prepare(`
    SELECT ${productColumns} FROM products WHERE id = ? AND origin = 'proprio' AND status = 'ativo'
  `);
  const editProduct = db.prepare(`
    UPDATE products SET name = ?, description = ?, price_cents = ?, image_url = ?, image_alt = ?, features = ?, status = ?, updated_at = ?
    WHERE id = ? AND origin = 'proprio'
    RETURNING ${productColumns}
  `);
  const deleteSession = db.prepare('DELETE FROM admin_sessions WHERE token_hash = ? AND expires_at > ?');
  const loginFailures = db.prepare(`
    SELECT COUNT(*) AS count, COALESCE(MAX(blocked_until), 0) AS blockedUntil FROM admin_login_failures
    WHERE address = ? AND failed_at > ?
  `);
  const addLoginFailure = db.prepare('INSERT INTO admin_login_failures (address, failed_at, blocked_until) VALUES (?, ?, ?)');
  const deleteOldFailures = db.prepare('DELETE FROM admin_login_failures WHERE failed_at <= ?');
  let sweepAt = 0;

  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    async setAccount(credentials) {
      if (!validCredentials(credentials)) throw new Error('Informe um usuário e uma senha válidos.');
      const salt = randomBytes(16);
      const hash = await deriveHash(credentials.password, salt, 64);
      transaction(() => {
        saveAccount.run(credentials.username.trim(), hash, salt);
        db.exec('DELETE FROM admin_sessions');
      });
    },

    async verifyCredentials({ username, password }) {
      const account = readAccount.get();
      const candidate = await deriveHash(password, account?.salt ?? dummySalt, 64);
      const matches = timingSafeEqual(candidate, account?.password_hash ?? dummyHash);
      return matches && account?.username === username.trim() ? account.salt : null;
    },

    loginBlockedUntil(address, now) {
      if (now >= sweepAt) {
        deleteOldFailures.run(now - loginWindowMs);
        sweepAt = now + loginWindowMs;
      }
      return loginFailures.get(address, now - loginWindowMs).blockedUntil;
    },

    completeLogin(address, salt, now) {
      return transaction(() => {
        const { count, blockedUntil } = loginFailures.get(address, now - loginWindowMs);
        if (blockedUntil > now) return { blockedUntil };

        if (salt) {
          const token = randomBytes(32).toString('base64url');
          deleteExpired.run(now);
          const { changes } = addSession.run(tokenHash(token), now + sessionSeconds * 1000, salt);
          if (changes) return { token };
        }

        addLoginFailure.run(address, now, count + 1 >= maxFailures ? now + loginWindowMs : 0);
        return {};
      });
    },

    hasSession(token, now) {
      return Boolean(token && findSession.get(tokenHash(token), now));
    },

    revokeSession(token, now) {
      return Boolean(token && deleteSession.run(tokenHash(token), now).changes);
    },

    createProduct(token, now, { name, description, priceCents, imageUrl, imageAlt, features }) {
      const timestamp = new Date(now).toISOString();
      return insertProduct.get(
        randomUUID(), name, description, priceCents, imageUrl, imageAlt, features, timestamp, timestamp, tokenHash(token), now,
      );
    },

    listOwnProducts() {
      return ownProducts.all();
    },

    listActiveProducts() {
      return activeProducts.all();
    },

    getActiveProduct(id) {
      return findActiveProduct.get(id);
    },

    updateProduct(token, now, id, changes) {
      return transaction(() => {
        if (!findSession.get(tokenHash(token), now)) return { unauthorized: true };
        const current = findProduct.get(id);
        if (!current) return { notFound: true };

        const { error, product } = validateProductPatch(changes, current);
        if (error) return { error };
        if (Object.entries(product).every(([key, value]) => current[key] === value)) return { product: current };

        const { name, description, priceCents, imageUrl, imageAlt, features, status } = product;
        const timestamp = new Date(Math.max(now, Date.parse(current.updatedAt) + 1)).toISOString();
        return { product: editProduct.get(name, description, priceCents, imageUrl, imageAlt, features, status, timestamp, id) };
      });
    },

    close() {
      db.close();
    },
  };
}
