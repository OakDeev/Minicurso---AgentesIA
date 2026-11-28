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

const account = { username: 'equipe', password: 'senha para o teste da jornada administrativa' };
const name = 'Caneca da oficina';
const original = 'Caneca de cerâmica.';
const updated = 'Caneca de cerâmica azul.';
const emptyCatalog = 'Nenhum produto disponível no momento.';
const emptyProducts = 'Nenhum produto cadastrado.';

async function startJourney(t, width) {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'pb11-browser-'));
  const databasePath = join(directory, 'test.sqlite');
  let browser;
  let server;
  t.after(async () => {
    if (browser) {
      browser.processHandle.kill();
      await browser.closed.catch(() => {});
    }
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    const path = await realpath(directory);
    if (dirname(path) === temp && basename(path).startsWith('pb11-browser-')) {
      await rm(path, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  const store = openAdminStore(databasePath);
  try {
    await store.setAccount(account);
  } finally {
    store.close();
  }
  server = createStoreServer({ databasePath });
  const faults = new Map();
  const [handleRequest] = server.listeners('request');
  server.removeListener('request', handleRequest);
  server.on('request', (request, response) => {
    const fault = request.method === 'GET' && faults.get(request.url);
    if (!fault) return handleRequest(request, response);
    faults.delete(request.url);
    fault(response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  browser = openBrowser(join(directory, 'profile'));
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => browser.send(method, params, sessionId);
  await page('Emulation.setDeviceMetricsOverride', {
    width, height: 900, deviceScaleFactor: 1, mobile: width === 375,
  });

  async function evaluate(expression) {
    const { result, exceptionDetails } = await page('Runtime.evaluate', { expression, returnByValue: true });
    assert.ok(!exceptionDetails, exceptionDetails?.exception?.description ?? exceptionDetails?.text);
    return result.value;
  }

  async function until(expression) {
    for (let attempt = 0; attempt < 160; attempt++) {
      if (await evaluate(expression)) return;
      await delay(25);
    }
    assert.fail(`Estado indisponível em ${width}px: ${expression}`);
  }

  async function press(key, windowsVirtualKeyCode, modifiers = 0) {
    const code = key === 'a' ? 'KeyA' : key;
    for (const type of ['keyDown', 'keyUp']) {
      const text = type === 'keyDown' && key === 'Enter' ? '\r' : undefined;
      await page('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, modifiers, text });
    }
  }

  async function tabTo(selector, role, name) {
    const matches = `document.activeElement.matches(${JSON.stringify(selector)})`;
    for (let attempt = 0; attempt < 24 && !(await evaluate(matches)); attempt++) await press('Tab', 9);
    assert.equal(await evaluate(matches), true, `Controle alcançável por Tab: ${name} em ${width}px.`);
    const { nodes } = await page('Accessibility.getFullAXTree');
    assert.ok(nodes.some((node) => !node.ignored && node.name?.value === name
      && (role === 'input' ? ['textbox', 'textField'].includes(node.role?.value) : node.role?.value === role)
      && node.properties?.some(({ name, value }) => name === 'focused' && value.value === true)),
    `Controle focado com nome acessível: ${name}.`);
    assert.equal(await evaluate(`(() => {
      const element = document.activeElement;
      const { left, right } = element.getBoundingClientRect();
      const { outlineStyle, outlineWidth } = getComputedStyle(element);
      const { clientWidth, scrollWidth } = document.documentElement;
      return innerWidth === ${width} && scrollWidth === clientWidth
        && left >= 0 && right <= clientWidth && element.matches(':focus-visible')
        && outlineStyle !== 'none' && parseFloat(outlineWidth) >= 2;
    })()`), true, `Foco visível e sem rolagem horizontal em ${width}px: ${name}.`);
  }

  async function activate(selector, name, role = 'button') {
    await tabTo(selector, role, name);
    await press('Enter', 13);
  }

  async function fill(selector, label, text) {
    await tabTo(selector, 'input', label);
    await press('a', 65, 2);
    await page('Input.insertText', { text });
  }

  const navigate = async (path) => {
    assert.equal((await page('Page.navigate', { url: base + path })).errorText, undefined);
  };
  const textIs = (selector, text) => until(
    `document.querySelector(${JSON.stringify(selector)})?.textContent === ${JSON.stringify(text)}`,
  );
  const visible = (selector) => until(`document.querySelector(${JSON.stringify(selector)})?.checkVisibility()`);

  return { page, faults, evaluate, until, activate, fill, navigate, textIs, visible, base };
}

for (const width of [375, 768, 1440]) {
  test(`PB-11 percorre a área administrativa por teclado a ${width}px`, { timeout: 30_000 }, async (t) => {
    const { page, faults, evaluate, until, activate, fill, navigate, textIs, visible, base } = await startJourney(t, width);
    const openAdmin = () => activate('a[href="admin.html"]', 'Área administrativa', 'link');
    const openStore = () => activate('a[href="index.html"]', 'Voltar à loja', 'link');
    const login = () => activate('#admin-login button', 'Entrar');
    const save = () => activate('#product-form button[type=submit]', 'Salvar produto');
    const edit = () => activate('#product-items button:first-child', `Editar ${name}`);
    const productState = (state) => textIs('#product-items .product-state', state);
    const descriptionIs = async (description) => {
      assert.equal(await evaluate('document.querySelector("#product-description").value'), description);
    };

    await navigate('/');
    await textIs('#status-produtos', emptyCatalog);
    if (width === 375) {
      const sessionPending = Promise.withResolvers();
      faults.set('/api/admin/session', (response) => {
        sessionPending.resolve(response);
      });
      await openAdmin();
      await textIs('#admin-status', 'Verificando sessão…');
      assert.equal(await evaluate('document.querySelector("#admin-login").hidden && document.querySelector("#admin-panel").hidden'), true);
      const response = await sessionPending.promise;
      response.writeHead(503).end();
      await textIs('#admin-error', 'Não foi possível se comunicar com o servidor. Tente novamente.');
      await visible('#admin-login');
      await openStore();
      await textIs('#status-produtos', emptyCatalog);
    }

    await openAdmin();
    await visible('#admin-login');
    assert.equal(await evaluate('location.pathname'), '/admin.html');
    assert.equal(await evaluate('document.querySelector("#admin-panel").hidden'), true);
    await fill('#admin-username', 'Usuário', account.username);
    if (width === 375) {
      await fill('#admin-password', 'Senha', 'senha incorreta');
      await login();
      await textIs('#admin-error', 'Usuário ou senha inválidos.');
      await visible('#admin-login');
      assert.equal(await evaluate('document.querySelector("#admin-panel").hidden'), true);
      faults.set('/api/admin/products', (response) => response.writeHead(503).end());
    }
    await fill('#admin-password', 'Senha', account.password);
    await login();
    await visible('#admin-logout');
    if (width === 375) {
      await textIs('#product-list-error', 'Não foi possível carregar os produtos. Tente novamente.');
      await activate('#retry-products', 'Tentar novamente');
    }
    await visible('#empty-products');
    await textIs('#empty-products', emptyProducts);
    await activate('#new-product', 'Cadastrar produto');
    await fill('#product-name', 'Nome', name);
    if (width === 375) {
      await fill('#product-description', 'Descrição detalhada', '   ');
      await save();
      await until('document.querySelector("#product-description").getAttribute("aria-invalid") === "true"');
      assert.match(await evaluate('document.querySelector("#product-error").textContent'), /descrição/i);
      assert.equal(await evaluate('document.querySelector("#product-name").value'), name);
      await descriptionIs('   ');
    }
    await fill('#product-description', 'Descrição detalhada', original);
    await save();
    await textIs('#product-list-status', 'Produto cadastrado com sucesso.');
    await visible('#product-list');
    await textIs('#product-items h3', name);
    await productState('Ativo');
    await openStore();
    await textIs('#produtos li h3', name);
    await openAdmin();
    await textIs('#product-items h3', name);

    await edit();
    assert.equal(await evaluate('document.querySelector("#product-name").value'), name);
    await descriptionIs(original);
    await fill('#product-description', 'Descrição detalhada', 'Alteração descartada.');
    await activate('#cancel-product', 'Voltar à lista');
    await until('document.querySelector("#product-list-status").textContent === ""');
    await edit();
    await descriptionIs(original);
    await fill('#product-description', 'Descrição detalhada', updated);
    await save();
    await textIs('#product-list-status', 'Produto atualizado com sucesso.');
    await visible('#product-list');
    await edit();
    await descriptionIs(updated);
    await activate('#cancel-product', 'Voltar à lista');
    await until('document.querySelector("#product-list-status").textContent === ""');

    const availability = '[id^=availability-]';
    await activate(availability, `Desativar ${name}`);
    await visible('#deactivate-dialog[open]');
    await textIs('#deactivate-description', `“${name}” deixará de aparecer na lista pública.`);
    await activate('#cancel-deactivation', 'Cancelar');
    await until('!document.querySelector("#deactivate-dialog").open');
    await productState('Ativo');
    await activate(availability, `Desativar ${name}`);
    await activate('#confirm-deactivation', 'Desativar produto');
    await productState('Inativo');
    await openStore();
    await textIs('#status-produtos', emptyCatalog);
    assert.equal(await evaluate('document.querySelectorAll("#produtos li").length'), 0);
    await openAdmin();
    await productState('Inativo');
    await activate(availability, `Reativar ${name}`);
    await productState('Ativo');

    const { cookies } = await page('Network.getCookies', { urls: [base + '/api/admin/session'] });
    const session = cookies.find(({ name }) => name === 'loja_admin_session');
    assert.ok(session);
    await activate('#admin-logout', 'Sair');
    await visible('#admin-login');
    assert.equal(await evaluate('document.querySelector("#admin-panel").hidden'), true);
    const oldSession = await fetch(base + '/api/admin/products', {
      headers: { Cookie: `${session.name}=${session.value}` },
    });
    assert.equal(oldSession.status, 401);
    await openStore();
    await textIs('#produtos li h3', name);
    assert.equal(await evaluate('location.pathname'), '/index.html');
  });
}
