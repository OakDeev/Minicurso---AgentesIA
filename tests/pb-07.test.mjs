import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openAdminStore, sessionSeconds } from '../server/src/admin-store.mjs';
import { createStoreServer } from '../server/src/server.mjs';

const account = { username: 'equipe', password: 'senha somente para os testes' };
const product = { name: 'Caneca d’água', description: "Cerâmica esmaltada.\nAlça de 3 polegadas." };
const date = '2026-11-28T12:00:00.000Z';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'pb07-test-'));
  const databasePath = join(directory, 'test.sqlite');
  let server;
  let origin;
  let time = Date.parse(date);

  async function stop() {
    if (!server) return;
    const closed = once(server, 'close');
    server.close();
    server = undefined;
    await closed;
  }

  t.after(async () => {
    await stop();
    await rm(directory, { recursive: true, force: true });
  });

  const store = openAdminStore(databasePath);
  try {
    await store.setAccount(account);
  } finally {
    store.close();
  }

  async function start() {
    server = createStoreServer({ databasePath, now: () => time });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = `http://127.0.0.1:${server.address().port}`;
  }

  function request(path, { method = 'POST', body, rawBody, headers } = {}) {
    return fetch(origin + path, {
      method,
      headers: { 'Content-Type': 'application/json', Origin: origin, ...headers },
      body: rawBody ?? JSON.stringify(body),
    });
  }

  function withDatabase(operation) {
    const db = new DatabaseSync(databasePath);
    try {
      return operation(db);
    } finally {
      db.close();
    }
  }

  await start();
  const signedIn = await request('/api/admin/session', { body: account });
  assert.equal(signedIn.status, 204);
  const cookie = signedIn.headers.get('set-cookie').split(';')[0];
  return {
    create: (body, headers) => request('/api/admin/products', { body, headers: { Cookie: cookie, ...headers } }),
    request,
    cookie,
    withDatabase,
    advance: (ms) => { time += ms; },
    restart: async () => { await stop(); await start(); },
  };
}

async function expectError(response, status, code) {
  assert.equal(response.status, status);
  const payload = await response.json();
  assert.deepEqual(Object.keys(payload), ['error']);
  assert.deepEqual(Object.keys(payload.error).sort(), ['code', 'message']);
  assert.equal(payload.error.code, code);
  assert.ok(payload.error.message.trim());
  return payload.error.message;
}

function countProducts(db) {
  return db.prepare('SELECT count(*) AS count FROM products').get().count;
}

test('cadastra produtos próprios ativos com identificadores distintos e datas UTC', async (t) => {
  const app = await fixture(t);
  const response = await app.create({ name: `  ${product.name}  `, description: product.description });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const record = await response.json();
  assert.ok(record.id);
  assert.deepEqual(record, {
    ...product, id: record.id, priceCents: null, imageUrl: null, imageAlt: null, features: null,
    origin: 'proprio', status: 'ativo', createdAt: date, updatedAt: date,
  });
  const second = await app.create(product);
  assert.equal(second.status, 201);
  assert.notEqual((await second.json()).id, record.id);
  assert.equal(app.withDatabase(countProducts), 2);
});

test('persiste preço em centavos, imagem, texto alternativo e características após reiniciar', async (t) => {
  const app = await fixture(t);
  app.withDatabase((db) => db.exec('DROP TABLE products'));
  await app.restart();
  const fields = {
    ...product,
    priceCents: 1234,
    imageUrl: 'https://example.com/fotos/caneca.jpg',
    imageAlt: 'Caneca branca sobre uma mesa',
    features: "Capacidade: 300 mL\nAcabamento 'brilhante'",
  };
  const response = await app.create(fields);
  assert.equal(response.status, 201);
  const record = await response.json();
  for (const [key, value] of Object.entries(fields)) assert.equal(record[key], value);
  await app.restart();
  const stored = app.withDatabase((db) => db.prepare(`
    SELECT id, name, description, origin, status, features, price_cents AS priceCents,
      image_url AS imageUrl, image_alt AS imageAlt, created_at AS createdAt, updated_at AS updatedAt
    FROM products WHERE id = ?
  `).get(record.id));
  assert.deepEqual({ ...stored }, record);
});

test('rejeita campos inválidos e aceita zero centavo', async (t) => {
  const app = await fixture(t);
  await expectError(await app.create([]), 400, 'invalid_product');
  const cases = [
    [{ name: ' \t ' }, 'invalid_name'],
    [{ description: '\n  ' }, 'invalid_description'],
    [{ description: undefined }, 'invalid_description'],
    [{ priceCents: -1 }, 'invalid_price'],
    [{ priceCents: 1.5 }, 'invalid_price'],
    [{ priceCents: '1234' }, 'invalid_price'],
    [{ priceCents: Number.MAX_SAFE_INTEGER + 1 }, 'invalid_price'],
    [{ imageUrl: 'http://example.com/foto.jpg', imageAlt: 'Caneca' }, 'invalid_image_url'],
    [{ imageUrl: 'https://', imageAlt: 'Caneca' }, 'invalid_image_url'],
    [{ imageUrl: 'https://example.com/foto.jpg', imageAlt: '  ' }, 'invalid_image_alt'],
    [{ imageAlt: 'Caneca' }, 'invalid_image_url'],
    [{ features: 42 }, 'invalid_features'],
  ];
  for (const [fields, code] of cases) {
    await expectError(await app.create({ ...product, ...fields }), 400, code);
  }
  assert.equal(app.withDatabase(countProducts), 0);
  const response = await app.create({ ...product, priceCents: 0, imageUrl: '', imageAlt: '', features: ' ' });
  assert.equal(response.status, 201);
  const record = await response.json();
  assert.equal(record.priceCents, 0);
  assert.equal(record.imageUrl, null);
  assert.equal(record.imageAlt, null);
  assert.equal(record.features, null);
});

test('valida o preço em centavos antes de qualquer arredondamento do JSON', async (t) => {
  const app = await fixture(t);
  const createWithPrice = (price) => app.request('/api/admin/products', {
    headers: { Cookie: app.cookie },
    rawBody: `{"name":"Caneca","description":"Caneca de cerâmica","priceCents":${price}}`,
  });

  for (const price of ['0.99999999999999999', '-1e-1000', '1e-1000', '9007199254740990.1']) {
    await expectError(await createWithPrice(price), 400, 'invalid_price');
  }
  assert.equal(app.withDatabase(countProducts), 0);

  for (const price of ['1234.0', '123400e-2']) {
    const response = await createWithPrice(price);
    assert.equal(response.status, 201);
    assert.equal((await response.json()).priceCents, 1234);
  }
});

test('exige sessão válida e origem autorizada antes de criar qualquer registro', async (t) => {
  const app = await fixture(t);
  const path = '/api/admin/products';
  await expectError(await app.request(path, { body: product }), 401, 'unauthorized');
  const blocked = { Origin: 'https://example.com' };
  await expectError(await app.request(path, { body: product, headers: blocked }), 401, 'unauthorized');
  await expectError(await app.create(product, blocked), 403, 'invalid_origin');
  await expectError(await app.create(product, { Cookie: 'loja_admin_session=' + 'a'.repeat(43) }), 401, 'unauthorized');
  const logoutResponse = await app.request('/api/admin/session', { method: 'DELETE', headers: { Cookie: app.cookie } });
  assert.equal(logoutResponse.status, 204);
  await expectError(await app.create(product), 401, 'unauthorized');
  const loginResponse = await app.request('/api/admin/session', { body: account });
  assert.equal(loginResponse.status, 204);
  const freshCookie = loginResponse.headers.get('set-cookie').split(';')[0];
  app.advance(sessionSeconds * 1000);
  await expectError(await app.create(product, { Cookie: freshCookie }), 401, 'unauthorized');
  assert.equal(app.withDatabase(countProducts), 0);
});

test('responde a falhas de persistência sem expor mensagens internas', async (t) => {
  const app = await fixture(t);
  app.withDatabase((db) => db.exec(`
    CREATE TRIGGER reject_product BEFORE INSERT ON products BEGIN
      SELECT RAISE(ABORT, 'detalhe interno do banco');
    END;
  `));
  const message = await expectError(await app.create(product), 500, 'internal_error');
  assert.doesNotMatch(message, /detalhe interno|SQLite|INSERT/i);
  assert.equal(app.withDatabase(countProducts), 0);
});
