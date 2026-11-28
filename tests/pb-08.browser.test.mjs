import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openAdminStore } from '../server/src/admin-store.mjs';
import { createStoreServer } from '../server/src/server.mjs';
import { openBrowser } from './support/chromium.mjs';

test('o painel preserva campos intocados e libera o login ao perder a sessão', { timeout: 20_000 }, async (t) => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'pb08-browser-'));
  const databasePath = join(directory, 'test.sqlite');
  let server;
  let browser;
  t.after(async () => {
    if (browser) {
      browser.processHandle.kill();
      await browser.closed.catch(() => {});
    }
    if (server?.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
    const path = await realpath(directory);
    if (dirname(path) === temp && basename(path).startsWith('pb08-browser-')) {
      await rm(path, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  const account = { username: 'equipe', password: 'senha para o teste de navegador' };
  const store = openAdminStore(databasePath);
  try {
    await store.setAccount(account);
  } finally {
    store.close();
  }
  server = createStoreServer({ databasePath });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = await fetch(`${base}/api/admin/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(account),
  });
  assert.equal(session.status, 204);
  const cookie = session.headers.get('set-cookie').split(';')[0];
  const description = 'Primeira linha\r\nSegunda linha';
  const productsUrl = `${base}/api/admin/products`;
  const created = await fetch(productsUrl, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Caneca', description }),
  });
  assert.equal(created.status, 201);

  browser = openBrowser(join(directory, 'profile'));
  const { send } = browser;
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  const [name, value] = cookie.split('=');
  const { success } = await page('Network.setCookie', { name, value, url: base, path: '/api/admin' });
  assert.equal(success, true);

  async function evaluate(expression) {
    const { result, exceptionDetails } = await page('Runtime.evaluate', { expression, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  async function until(expression) {
    for (let attempt = 0; attempt < 160; attempt++) {
      if (await evaluate(expression)) return;
      await delay(25);
    }
    assert.fail(`Estado do painel indisponível: ${expression}`);
  }

  assert.equal((await page('Page.navigate', { url: `${base}/admin.html` })).errorText, undefined);
  await until('document.querySelector("#product-items h3")?.textContent === "Caneca"');

  await t.test('editar o nome mantém as quebras de linha na descrição', async () => {
    await evaluate('document.querySelector("#product-items button").click()');
    await evaluate('document.querySelector("#product-name").value = "Caneca revisada"');
    await evaluate('document.querySelector("#product-form").requestSubmit()');
    await until('document.querySelector("#product-status").textContent.includes("atualizado com sucesso")');
    const response = await fetch(productsUrl, { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    const [updated] = await response.json();
    assert.equal(updated.name, 'Caneca revisada');
    assert.equal(updated.description, description);
  });

  await t.test('restaurar o painel com sessão revogada fecha a confirmação', async () => {
    await evaluate('document.querySelector("#cancel-product").click()');
    await until('document.querySelector("#product-items h3")?.textContent === "Caneca revisada"');
    await evaluate('document.querySelector("[id^=availability-]").click()');
    assert.equal(await evaluate('document.querySelector("#deactivate-dialog").open'), true);
    const signOut = await fetch(`${base}/api/admin/session`, { method: 'DELETE', headers: { Cookie: cookie } });
    assert.equal(signOut.status, 204);
    await evaluate('dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))');
    await until('!document.querySelector("#admin-login").hidden');
    assert.equal(await evaluate('document.querySelector("#deactivate-dialog").open'), false);
  });
});
