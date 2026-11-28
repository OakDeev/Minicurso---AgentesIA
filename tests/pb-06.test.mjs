import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runAdminSetup } from '../server/src/admin-setup.mjs';
import { openAdminStore } from '../server/src/admin-store.mjs';
import { createStoreServer } from '../server/src/server.mjs';

const account = { username: 'equipe', password: 'senha somente para os testes' };
const endpoint = '/api/admin/session';

async function fixture(t, { secure = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pb06-test-'));
  const databasePath = join(dir, 'test.sqlite');
  const store = openAdminStore(databasePath);
  try {
    await store.setAccount(account);
  } finally {
    store.close();
  }

  let time = Date.UTC(2026, 10, 27);
  const servers = new Set();
  const stop = async (server) => {
    if (!servers.delete(server)) return;
    const closed = once(server, 'close');
    server.close();
    await closed;
  };
  t.after(async () => {
    for (const server of servers) await stop(server);
    await rm(dir, { recursive: true, force: true });
  });

  async function start() {
    const server = createStoreServer({ databasePath, secure, now: () => time });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    servers.add(server);
    const base = `http://127.0.0.1:${server.address().port}`;
    const request = (method = 'GET', { cookie, body, headers, path = endpoint } = {}) => fetch(base + path, {
      method,
      headers: {
        ...(cookie && { Cookie: cookie }),
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { base, request, stop: () => stop(server) };
  }

  return { ...await start(), databasePath, start, advance: (ms) => { time += ms; } };
}

async function login(request, options = {}) {
  const response = await request('POST', { body: account, ...options });
  assert.equal(response.status, 204);
  const header = response.headers.get('set-cookie');
  assert.match(header, /(?:^|; )HttpOnly(?:;|$)/);
  assert.match(header, /(?:^|; )SameSite=Strict(?:;|$)/);
  assert.match(header, /(?:^|; )Max-Age=28800(?:;|$)/);
  const [cookie] = header.split(';');
  assert.match(cookie, /^[^=]+=[\w-]{43}$/);
  assert.equal(await response.text(), '');
  return { cookie, header };
}

test('a sessão dura oito horas e continua válida após reiniciar o servidor', async (t) => {
  const app = await fixture(t);
  const { cookie, header } = await login(app.request, { headers: { Origin: app.base } });
  assert.doesNotMatch(header, /; Secure/);
  await app.stop();
  const { request } = await app.start();
  app.advance(8 * 60 * 60 * 1000 - 1);
  const valid = await request('GET', { cookie });
  assert.equal(valid.status, 200);
  assert.deepEqual(await valid.json(), { authenticated: true });
  assert.equal(valid.headers.get('cache-control'), 'no-store');
  app.advance(1);
  assert.equal((await request('GET', { cookie })).status, 401);
  assert.equal((await request('DELETE', { cookie })).status, 401);
});

test('a sessão em produção possui o atributo Secure', async (t) => {
  const { request } = await fixture(t, { secure: true });
  const { header } = await login(request);
  assert.match(header, /(?:^|; )Secure(?:;|$)/);
});

test('sair revoga o cookie apresentado sem revogar outra sessão', async (t) => {
  const { request } = await fixture(t);
  const { cookie } = await login(request);
  const { cookie: other } = await login(request);
  assert.notEqual(cookie, other);
  const logout = await request('DELETE', { cookie });
  assert.equal(logout.status, 204);
  assert.match(logout.headers.get('set-cookie'), /(?:^|; )Max-Age=0(?:;|$)/);
  assert.equal((await request('GET', { cookie })).status, 401);
  assert.equal((await request('DELETE', { cookie })).status, 401);
  assert.equal((await request('GET', { cookie: other })).status, 200);
});

test('sessões ausentes ou forjadas recebem 401 nas operações protegidas', async (t) => {
  const { request } = await fixture(t);
  const { cookie } = await login(request);
  const forged = cookie.replace(/=.*/, `=${'A'.repeat(43)}`);
  for (const method of ['GET', 'DELETE']) {
    assert.equal((await request(method)).status, 401);
    assert.equal((await request(method, { cookie: forged })).status, 401);
  }
});

test('a redefinição pelo comando local oculta a senha, troca o salt e revoga todas as sessões', async (t) => {
  const { request, databasePath } = await fixture(t);
  const newCredentials = { username: 'responsavel', password: 'uma senha diferente para teste' };
  const { cookie } = await login(request);
  const { cookie: other } = await login(request);
  const getAccounts = () => {
    const database = new DatabaseSync(databasePath);
    try {
      return database.prepare('SELECT username, password_hash, salt FROM admin_accounts').all();
    } finally {
      database.close();
    }
  };
  const [before] = getAccounts();
  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = () => {};
  let transcript = '';
  let sentUser = false;
  let sentPassword = false;
  output.setEncoding('utf8').on('data', (chunk) => {
    transcript += chunk;
    if (!sentUser && chunk.includes('Usuário')) {
      sentUser = true;
      setImmediate(() => input.write(`${newCredentials.username}\r`));
    }
    if (!sentPassword && chunk.includes('Senha')) {
      sentPassword = true;
      setImmediate(() => input.write(`${newCredentials.password}\r`));
    }
  });
  await runAdminSetup({ databasePath, input, output });
  assert.ok(sentUser && sentPassword);
  assert.ok(!transcript.includes(newCredentials.password));
  const accounts = getAccounts();
  assert.equal(accounts.length, 1);
  const [after] = accounts;
  assert.equal(after.username, newCredentials.username);
  assert.notDeepEqual(after.salt, before.salt);
  assert.equal(after.salt.length, 16);
  assert.deepEqual(Buffer.from(after.password_hash), scryptSync(newCredentials.password, after.salt, 64));
  assert.equal((await request('GET', { cookie })).status, 401);
  assert.equal((await request('GET', { cookie: other })).status, 401);
  assert.equal((await request('POST', { body: account })).status, 401);
  await login(request, { body: newCredentials });
});

test('usuário desconhecido e senha incorreta retornam o mesmo erro', async (t) => {
  const { request } = await fixture(t);
  const a = await request('POST', { body: { ...account, username: 'desconhecido' } });
  const b = await request('POST', { body: { ...account, password: 'incorreta' } });
  assert.equal(a.status, 401);
  assert.equal(b.status, 401);
  assert.deepEqual(await a.json(), await b.json());
  assert.equal(a.headers.get('set-cookie'), null);
});

test('a quinta falha na janela de 15 minutos inicia um bloqueio de 15 minutos', async (t) => {
  const { request, advance } = await fixture(t);
  const invalid = { body: { ...account, password: 'incorreta' } };
  assert.equal((await request('POST', invalid)).status, 401);
  advance(14 * 60 * 1000);
  for (let count = 0; count < 4; count++) {
    assert.equal((await request('POST', invalid)).status, 401);
  }
  const blocked = await request('POST', { body: account, headers: { 'X-Forwarded-For': '192.0.2.1' } });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '900');
  assert.match((await blocked.json()).error.message, /tente novamente/i);
  advance(15 * 60 * 1000 - 1000);
  assert.equal((await request('POST', { body: account })).status, 429);
  advance(1000);
  await login(request);
});

test('reiniciar o servidor preserva o tempo restante do bloqueio de login', async (t) => {
  const app = await fixture(t);
  const invalid = { body: { ...account, password: 'incorreta' } };
  for (let count = 0; count < 5; count++) {
    assert.equal((await app.request('POST', invalid)).status, 401);
  }
  app.advance(5 * 60 * 1000);
  await app.stop();
  const { request } = await app.start();
  const blocked = await request('POST', { body: account });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '600');
  app.advance(10 * 60 * 1000);
  await login(request);
});

test('falhas com 15 minutos completos deixam a janela de contagem', async (t) => {
  const { request, advance } = await fixture(t);
  const invalid = { body: { ...account, password: 'incorreta' } };
  assert.equal((await request('POST', invalid)).status, 401);
  advance(15 * 60 * 1000);
  for (let count = 0; count < 4; count++) {
    assert.equal((await request('POST', invalid)).status, 401);
  }
  await login(request);
});

test('origens cruzadas não criam nem acessam ou encerram sessões', async (t) => {
  const { request } = await fixture(t);
  const { cookie } = await login(request);
  for (const method of ['GET', 'POST', 'DELETE']) {
    const response = await request(method, {
      cookie,
      headers: { Origin: 'https://outra-origem.example' },
      body: method === 'POST' ? account : undefined,
    });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.equal(response.headers.get('set-cookie'), null);
  }
  assert.equal((await request('DELETE', { cookie, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 401);
  assert.equal((await request('GET', { cookie })).status, 200);
});

test('entradas malformadas recebem erro JSON sem revelar dados e o banco fica fora do site', async (t) => {
  const { request } = await fixture(t);
  for (const body of [null, {}, { ...account, username: [] }, { ...account, username: '  ' },
    { ...account, password: '' }, { ...account, senhaExtra: 'ignorar' }, { ...account, password: 'a'.repeat(9000) }]) {
    const response = await request('POST', { body });
    assert.equal(response.status, 400);
    assert.match(response.headers.get('content-type'), /application\/json/);
    assert.doesNotMatch(await response.text(), /somente para os testes|password_hash|SQLITE/);
  }
  const wrongType = await request('POST', { body: account, headers: { 'Content-Type': 'text/plain' } });
  assert.equal(wrongType.status, 400);
  for (const path of ['/server/data/loja.sqlite', '/server/src/admin-store.mjs', '/.git/config']) {
    assert.equal((await request('GET', { path })).status, 404);
  }
  const home = await request('GET', { path: '/' });
  assert.equal(home.status, 200);
  assert.match(await home.text(), /<a href="admin\.html">Área administrativa<\/a>/);
});

test('a configuração recusa um banco dentro de client antes de abrir o arquivo', async (t) => {
  const publicDir = fileURLToPath(new URL('../client/', import.meta.url));
  const directory = await mkdtemp(join(publicDir, '.pb06-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.throws(() => {
    const store = openAdminStore(join(directory, 'database.sqlite'));
    store.close();
  }, /fora de client\//);
});
