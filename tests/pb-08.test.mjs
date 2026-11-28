import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openAdminStore } from '../server/src/admin-store.mjs';
import { createStoreServer } from '../server/src/server.mjs';

const account = { username: 'equipe', password: 'senha somente para os testes' };
const productsPath = '/api/admin/products';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'pb08-test-'));
  const databasePath = join(directory, 'test.sqlite');
  let server;
  let origin;
  let cookie;
  let time = Date.parse('2026-11-28T12:00:00Z');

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

  function request(path, { method = 'GET', body, rawBody, authenticated = true, headers } = {}) {
    const data = rawBody ?? JSON.stringify(body);
    return fetch(origin + path, {
      method,
      headers: {
        Origin: origin,
        ...(authenticated && cookie && { Cookie: cookie }),
        ...(data !== undefined && { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: data,
    });
  }

  async function add(name, fields = {}) {
    const response = await request(productsPath, {
      method: 'POST', body: { name, description: 'Descrição original do produto.', ...fields },
    });
    assert.equal(response.status, 201);
    return response.json();
  }

  async function list() {
    const response = await request(productsPath);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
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
  const login = await request('/api/admin/session', { method: 'POST', body: account });
  assert.equal(login.status, 204);
  cookie = login.headers.get('set-cookie').split(';')[0];
  return {
    request, add, list, withDatabase,
    patch: (id, body, options) => request(`${productsPath}/${id}`, { method: 'PATCH', body, ...options }),
    advance: (ms) => { time += ms; },
    restart: async () => { await stop(); await start(); },
  };
}

async function expectError(response, status, code) {
  assert.equal(response.status, status);
  const { error } = await response.json();
  assert.deepEqual(Object.keys(error).sort(), ['code', 'message']);
  assert.equal(error.code, code);
  assert.ok(error.message.trim());
  return error.message;
}

test('lista produtos próprios ativos e inativos do mais recente para o mais antigo', async (t) => {
  const app = await fixture(t);
  assert.deepEqual(await app.list(), []);
  const first = await app.add('Primeiro');
  app.advance(1000);
  const second = await app.add('Segundo');
  const third = await app.add('Terceiro');
  const external = await app.add('Externo');
  app.withDatabase((db) => {
    db.prepare("UPDATE products SET status = 'inativo' WHERE id = ?").run(second.id);
    db.exec('PRAGMA ignore_check_constraints = ON');
    db.prepare("UPDATE products SET origin = 'yamaha' WHERE id = ?").run(external.id);
  });
  assert.deepEqual(await app.list(), [third, { ...second, status: 'inativo' }, first]);
});

test('edita parcialmente um produto, preserva sua identidade e mantém a edição após reiniciar', async (t) => {
  const app = await fixture(t);
  const product = await app.add('Detalhes antigos', {
    priceCents: 1234, imageUrl: 'https://example.com/caneca.jpg', imageAlt: 'Caneca', features: 'Cerâmica',
  });
  app.advance(1000);
  const response = await app.patch(product.id, { name: "Caneca d'água", imageUrl: null, imageAlt: null, priceCents: 0 });
  assert.equal(response.status, 200);
  const updated = {
    ...product, name: "Caneca d'água", imageUrl: null, imageAlt: null, priceCents: 0,
    updatedAt: '2026-11-28T12:00:01.000Z',
  };
  assert.deepEqual(await response.json(), updated);
  await app.restart();
  assert.deepEqual(await app.list(), [updated]);
});

test('aplica as regras de PB-07 à edição e preserva o registro em caso de erro', async (t) => {
  const app = await fixture(t);
  const product = await app.add('Nome anterior', { imageUrl: 'https://example.com/caneca.jpg', imageAlt: 'Caneca' });
  const cases = [
    [{ name: '  ' }, 'invalid_name'],
    [{ description: '' }, 'invalid_description'],
    [{ priceCents: -1 }, 'invalid_price'],
    [{ imageUrl: 'http://example.com/caneca.jpg' }, 'invalid_image_url'],
    [{ imageAlt: null }, 'invalid_image_alt'],
    [{ features: [1] }, 'invalid_features'],
    [{ origin: 'yamaha' }, 'invalid_product'],
    [{}, 'invalid_product'],
    [[], 'invalid_product'],
  ];
  for (const [changes, code] of cases) {
    await expectError(await app.patch(product.id, changes), 400, code);
  }
  await expectError(await app.patch(product.id, undefined, { rawBody: '{"priceCents":0.99999999999999999}' }), 400, 'invalid_price');
  assert.deepEqual(await app.list(), [product]);
});

test('exige sessão válida e autorização para consultar e editar produtos', async (t) => {
  const app = await fixture(t);
  const product = await app.add('Original');
  const blocked = { Origin: 'https://example.com' };
  await expectError(await app.request(productsPath, { authenticated: false }), 401, 'unauthorized');
  await expectError(await app.patch(product.id, { name: 'Alterado' }, { authenticated: false }), 401, 'unauthorized');
  await expectError(await app.request(productsPath, { headers: blocked }), 403, 'invalid_origin');
  await expectError(await app.patch(product.id, { name: 'Alterado' }, { headers: blocked }), 403, 'invalid_origin');
  assert.equal((await app.request('/api/admin/session', { method: 'DELETE' })).status, 204);
  await expectError(await app.request(productsPath), 401, 'unauthorized');
  await expectError(await app.patch(product.id, { name: 'Alterado' }), 401, 'unauthorized');
  assert.equal(app.withDatabase((db) => db.prepare('SELECT name FROM products').get().name), product.name);
});

test('retorna 404 para produto ausente ou de outra origem, sem modificar nenhum registro', async (t) => {
  const app = await fixture(t);
  const own = await app.add('Próprio');
  const external = await app.add('Externo');
  app.withDatabase((db) => {
    db.exec('PRAGMA ignore_check_constraints = ON');
    db.prepare("UPDATE products SET origin = 'yamaha' WHERE id = ?").run(external.id);
  });
  await expectError(await app.patch(external.id, { name: 'Alterado' }), 404, 'not_found');
  await expectError(await app.patch('identificador-ausente', { name: 'Alterado' }), 404, 'not_found');
  assert.deepEqual(await app.list(), [own]);
  assert.equal(app.withDatabase((db) => db.prepare('SELECT name FROM products WHERE id = ?').get(external.id).name), external.name);
});

test('desativa sem apagar, persiste após reiniciar e pode reativar o mesmo produto', async (t) => {
  const app = await fixture(t);
  const product = await app.add('Caneca');
  app.advance(1000);
  const external = await app.add('Externo');
  const other = await app.add('Ainda disponível');
  const activeProducts = async () => {
    const response = await app.request('/api/products', { authenticated: false });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  };
  app.withDatabase((db) => {
    db.exec('PRAGMA ignore_check_constraints = ON');
    db.prepare("UPDATE products SET origin = 'yamaha' WHERE id = ?").run(external.id);
  });
  assert.deepEqual(await activeProducts(), [other, product]);

  const disabled = await app.patch(product.id, { status: 'inativo' });
  assert.equal(disabled.status, 200);
  const inactive = { ...product, status: 'inativo', updatedAt: '2026-11-28T12:00:01.000Z' };
  assert.deepEqual(await disabled.json(), inactive);
  assert.deepEqual(await activeProducts(), [other]);
  await app.restart();
  assert.deepEqual(await app.list(), [other, inactive]);
  assert.deepEqual(await activeProducts(), [other]);

  app.advance(1000);
  const repeated = await app.patch(product.id, { status: 'inativo' });
  assert.equal(repeated.status, 200);
  assert.deepEqual(await repeated.json(), inactive);
  const enabled = await app.patch(product.id, { status: 'ativo' });
  assert.equal(enabled.status, 200);
  const reactivated = { ...product, updatedAt: '2026-11-28T12:00:02.000Z' };
  assert.deepEqual(await enabled.json(), reactivated);
  assert.deepEqual(await activeProducts(), [other, reactivated]);
});

test('rejeita estados inválidos e preserva a última disponibilidade confirmada se a gravação falhar', async (t) => {
  const app = await fixture(t);
  const product = await app.add('Caneca');
  await expectError(await app.patch(product.id, { status: 'removido' }), 400, 'invalid_status');
  await expectError(await app.patch(product.id, { status: null }), 400, 'invalid_status');
  app.withDatabase((db) => db.exec(`
    CREATE TRIGGER reject_status BEFORE UPDATE OF status ON products
    WHEN OLD.status <> NEW.status BEGIN
      SELECT RAISE(ABORT, 'detalhe interno do banco');
    END;
  `));
  const message = await expectError(await app.patch(product.id, { status: 'inativo' }), 500, 'internal_error');
  assert.doesNotMatch(message, /detalhe interno|SQLite|UPDATE/i);
  assert.deepEqual(await app.list(), [product]);
  assert.deepEqual(await (await app.request('/api/products', { authenticated: false })).json(), [product]);
});
