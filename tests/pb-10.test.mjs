import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createStoreServer } from '../server/src/server.mjs';
import { openBrowser } from './support/chromium.mjs';

const path = '/api/products';
const loading = 'Carregando detalhes…';
const unavailable = 'Este produto não está disponível.';
const failure = 'Não foi possível carregar os detalhes.';
const date = '2026-11-28T12:00:00.000Z';
const simple = {
  id: '5cc67bf1-90fe-4a1a-b382-238675b64cb5', name: 'Caderno', description: 'Capa de papel reciclado.',
  priceCents: null, imageUrl: null, imageAlt: null, features: null, origin: 'proprio',
  status: 'ativo', createdAt: date, updatedAt: date,
};
const detailed = {
  ...simple, id: 'd781dddd-96f9-47e1-8f1b-a2ccdf3595bd', name: 'Caneca', priceCents: 0,
  description: '<strong>Caneca de cerâmica</strong>\n' + 'longo'.repeat(350) + '\n'.repeat(45) + 'Fim da descrição.',
  features: '<em>Esmaltada</em>\nCapacidade de 250 ml.', imageUrl: '/images/caneca.svg', imageAlt: 'Caneca de cerâmica',
};

async function fixture(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'pb10-'));
  const databasePath = join(directory, 'test.sqlite');
  const server = createStoreServer({ databasePath });
  const database = new DatabaseSync(databasePath);
  let browser;
  t.after(async () => {
    if (browser) {
      browser.processHandle.kill();
      await browser.closed.catch(() => {});
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    database.close();
    assert.equal(await realpath(directory), directory);
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const insert = database.prepare(`
    INSERT INTO products (id, name, description, price_cents, image_url, image_alt, features, origin, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const p of [simple, detailed]) {
    insert.run(p.id, p.name, p.description, p.priceCents, p.imageUrl, p.imageAlt, p.features,
      p.origin, p.status, p.createdAt, p.updatedAt);
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, database, server,
    openBrowser: () => { browser = openBrowser(join(directory, 'profile')); return browser; },
    setStatus: (id, status) => database.prepare('UPDATE products SET status = ? WHERE id = ?').run(status, id),
    get: (id, method = 'GET') => fetch(`${base}${path}/${id}`, { method }),
  };
}

async function expectError(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const payload = await response.json();
  assert.deepEqual(Object.keys(payload), ['error']);
  const { error } = payload;
  assert.deepEqual(Object.keys(error).sort(), ['code', 'message']);
  assert.equal(error.code, code);
  assert.ok(error.message.trim());
  return error.message;
}

test('o detalhe público retorna o mesmo objeto da lista e reflete a disponibilidade atual', async (t) => {
  const app = await fixture(t);
  const catalog = await (await fetch(app.base + path)).json();
  for (const product of [simple, detailed]) {
    const response = await app.get(product.id);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const detail = await response.json();
    assert.deepEqual(detail, product);
    assert.deepEqual(detail, catalog.find(({ id }) => id === product.id));
  }
  await expectError(await app.get('desconhecido'), 404, 'product_not_found');
  app.setStatus(detailed.id, 'inativo');
  await expectError(await app.get(detailed.id), 404, 'product_not_found');
  app.setStatus(detailed.id, 'ativo');
  assert.deepEqual(await (await app.get(detailed.id)).json(), detailed);
  app.database.exec('PRAGMA ignore_check_constraints = ON');
  app.database.prepare("UPDATE products SET origin = 'yamaha' WHERE id = ?").run(detailed.id);
  await expectError(await app.get(detailed.id), 404, 'product_not_found');
});

test('o detalhe aceita apenas GET e oculta erros do SQLite', async (t) => {
  const app = await fixture(t);
  for (const method of ['POST', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']) {
    const response = await app.get(detailed.id, method);
    assert.equal(response.headers.get('allow'), 'GET');
    if (method === 'HEAD') assert.equal(response.status, 405);
    else await expectError(response, 405, 'method_not_allowed');
  }
  app.database.exec('ALTER TABLE products RENAME TO internal_products');
  const message = await expectError(await app.get(detailed.id), 500, 'internal_error');
  assert.equal(message, 'Não foi possível concluir a solicitação.');
});

test('PB-10 abre detalhes atualizados e permite navegar e rolar o modal nas três larguras', { timeout: 35_000 }, async (t) => {
  const app = await fixture(t);
  const requests = [];
  let intercept;
  const [handleRequest] = app.server.listeners('request');
  app.server.removeListener('request', handleRequest);
  app.server.on('request', (request, response) => {
    if (request.method === 'GET' && request.url.startsWith(`${path}/`)) {
      requests.push(request.url);
      if (intercept) return intercept(request, response);
    }
    return handleRequest(request, response);
  });
  const { send } = app.openBrowser();
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page('Network.enable');
  await page('Network.setBlockedURLs', { urls: ['*://fonts.googleapis.com/*'] });

  async function evaluate(expression) {
    const { result, exceptionDetails } = await page('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    });
    assert.ok(!exceptionDetails, exceptionDetails?.exception?.description ?? exceptionDetails?.text);
    return result.value;
  }

  async function until(predicate, message) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await predicate()) return;
      await delay(25);
    }
    assert.fail(message);
  }

  async function press(key, windowsVirtualKeyCode, modifiers = 0) {
    for (const type of ['keyDown', 'keyUp']) {
      await page('Input.dispatchKeyEvent', {
        type, key, code: key, windowsVirtualKeyCode, modifiers,
        text: type === 'keyDown' && key === 'Enter' ? '\r' : undefined,
      });
    }
  }

  async function click(expression) {
    const point = await evaluate(`(() => {
      const element = ${expression};
      element.scrollIntoView({ behavior: 'instant', block: 'center' });
      const { left, top, width, height } = element.getBoundingClientRect();
      return { x: left + width / 2, y: top + height / 2 };
    })()`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await page('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    }
  }

  const dialog = 'document.querySelector("dialog[open]")';
  const controls = '[...document.querySelectorAll("#lista-produtos li button")]';
  const status = () => evaluate(`${dialog}?.querySelector('[role="status"]').textContent`);
  const focusCard = (index) => evaluate(`${controls}[${index}].focus()`);
  const focusIs = (expression) => evaluate(`document.activeElement === ${expression}`);
  const hasVisibleFocus = () => evaluate(`(() => {
    const active = document.activeElement;
    const style = getComputedStyle(active);
    return active.matches(':focus-visible') && style.outlineStyle !== 'none'
      && parseFloat(style.outlineWidth) >= 2 && style.outlineColor !== 'rgba(0, 0, 0, 0)';
  })()`);
  const closeButton = `${dialog}?.querySelector('button')`;
  const retryButton = `${dialog}?.querySelectorAll('button')[1]`;
  const content = () => evaluate(`(() => {
    const article = ${dialog}?.querySelector('article:not([hidden])');
    if (!article) return null;
    const image = article.querySelector('img:not([hidden])');
    return {
      name: article.querySelector('h3').textContent,
      paragraphs: [...article.querySelectorAll('p')].filter(p => p.checkVisibility()).map(p => p.textContent),
      markup: Boolean(article.querySelector('em, strong')),
      price: article.innerText.match(/R\\$\\s[\\d.,]+/)?.[0].replace(/\\s/g, ' ') ?? null,
      image: image && [image.getAttribute('src'), image.alt],
    };
  })()`);

  for (const width of [375, 768, 1440]) {
    await page('Emulation.setDeviceMetricsOverride', { width, height: 640, deviceScaleFactor: 1, mobile: width === 375 });
    const url = `${app.base}/#produtos`;
    assert.equal((await page('Page.navigate', { url })).errorText, undefined);
    await until(async () => await evaluate(`${controls}.length`) === 2, 'Cada cartão oferece Ver detalhes.');
    const currentName = width === 375 ? 'Caneca atualizada' : detailed.name;
    app.database.prepare('UPDATE products SET name = ? WHERE id = ?').run(currentName, detailed.id);
    let release;
    intercept = (request, response) => { release = () => handleRequest(request, response); };
    await focusCard(0);
    await press('Enter', 13);
    await until(() => release, 'O botão deve iniciar a consulta de detalhe.');
    assert.equal(requests.at(-1), `${path}/${detailed.id}`);
    assert.equal(await evaluate('location.href'), url);
    assert.equal(await status(), loading);
    assert.equal(await content(), null);
    assert.equal(await focusIs(closeButton), true);
    const { nodes } = await page('Accessibility.getFullAXTree');
    for (const [role, label] of [['dialog', 'Detalhes do produto'], ['button', 'Fechar'], ['StaticText', loading]]) {
      assert.ok(nodes.some(({ ignored, role: nodeRole, name }) => !ignored && nodeRole?.value === role && name?.value === label));
    }
    const liveStatus = nodes.find(({ ignored, role, childIds }) => !ignored && role?.value === 'status'
      && nodes.some(({ nodeId, name }) => childIds?.includes(nodeId) && name?.value === loading));
    assert.ok(liveStatus?.properties.some(({ name, value }) => name === 'live' && value.value === 'polite'));
    assert.equal(await hasVisibleFocus(), true);
    await press('Tab', 9);
    assert.equal(await focusIs(closeButton), true);
    intercept = undefined;
    await release();
    await until(async () => (await content())?.name === currentName, 'A janela deve renderizar o produto atualizado.');
    const rendered = await content();
    assert.ok(rendered.paragraphs.includes('Produto próprio'));
    assert.ok(rendered.paragraphs.includes(detailed.description));
    assert.ok(rendered.paragraphs.includes(detailed.features));
    assert.equal(rendered.markup, false);
    assert.equal(rendered.price, 'R$ 0,00');
    assert.deepEqual(rendered.image, [detailed.imageUrl, detailed.imageAlt]);
    await until(() => evaluate(`${dialog}.querySelector('img').naturalWidth > 0`), 'A imagem deve carregar.');
    await press('Tab', 9);
    assert.equal(await evaluate(`${dialog}.contains(document.activeElement) && document.activeElement !== ${closeButton}`), true);
    assert.equal(await hasVisibleFocus(), true);
    assert.equal(await evaluate(`(() => {
      const dialog = ${dialog};
      const scroller = document.activeElement;
      const description = [...dialog.querySelectorAll('p')].find(p => p.textContent.includes('Fim da descrição.'));
      const features = [...dialog.querySelectorAll('p')].find(p => p.textContent.includes('Capacidade de 250 ml.'));
      if (![description, features].every(p => ['pre-wrap', 'pre-line', 'break-spaces'].includes(getComputedStyle(p).whiteSpace))) return false;
      scroller.scrollTop = scroller.scrollHeight;
      const button = dialog.querySelector('button').getBoundingClientRect();
      const bounds = dialog.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= ${width} && button.top >= 0 && button.bottom <= innerHeight
        && scroller.scrollTop > 0 && scroller.scrollWidth === scroller.clientWidth
        && dialog.scrollWidth === dialog.clientWidth;
    })()`), true, `A janela deve ter rolagem vertical e caber em ${width}px.`);
    await press('Tab', 9);
    assert.equal(await focusIs(closeButton), true);
    await press('Tab', 9, 8);
    assert.equal(await evaluate(`${dialog}.contains(document.activeElement) && document.activeElement !== ${closeButton}`), true);
    await press('Escape', 27);
    assert.equal(await evaluate(`Boolean(${dialog})`), false);
    assert.equal(await focusIs(`${controls}[0]`), true);
  }

  assert.equal(await evaluate(`${controls}[0].textContent`), 'Ver detalhes');
  app.setStatus(detailed.id, 'inativo');
  await click(`${controls}[0]`);
  await until(async () => await status() === unavailable, 'O produto desativado deve aparecer como indisponível.');
  assert.equal(await content(), null);
  assert.equal(await evaluate(`${retryButton}.checkVisibility()`), false);
  await click(closeButton);
  assert.equal(await focusIs(`${controls}[0]`), true);
  app.setStatus(detailed.id, 'ativo');

  intercept = (_request, response) => response.destroy();
  await evaluate(`${controls}[1].click()`);
  await until(async () => await status() === failure, 'A falha de rede deve oferecer uma nova tentativa.');
  assert.equal(await evaluate(`${retryButton}.checkVisibility()`), true);
  await evaluate(`${closeButton}.click()`);

  intercept = (_request, response) => response.writeHead(503).end();
  await evaluate(`${controls}[1].click()`);
  await until(async () => await status() === failure, 'A falha deve oferecer uma nova tentativa.');
  assert.equal(await evaluate(`${retryButton}.textContent`), 'Tentar novamente');
  assert.equal(await evaluate(`${retryButton}.checkVisibility()`), true);
  const { nodes: errorNodes } = await page('Accessibility.getFullAXTree');
  assert.ok(errorNodes.some(({ ignored, role, name }) => !ignored && role?.value === 'button' && name?.value === 'Tentar novamente'));
  await press('Tab', 9);
  assert.equal(await focusIs(retryButton), true);
  assert.equal(await hasVisibleFocus(), true);
  intercept = undefined;
  const beforeRetry = requests.length;
  await press('Enter', 13);
  await until(async () => (await content())?.name === simple.name, 'A nova tentativa deve carregar o mesmo item.');
  assert.deepEqual(requests.slice(beforeRetry), [`${path}/${simple.id}`]);
  assert.equal(await focusIs(closeButton), true);
  assert.deepEqual(await content(), {
    name: simple.name, paragraphs: ['Produto próprio', simple.description], markup: false, price: null, image: null,
  });
  await evaluate(`${closeButton}.click()`);
  assert.equal(await focusIs(`${controls}[1]`), true);

  await evaluate(`(() => {
    const fetchReal = window.fetch;
    window.fetch = (url, options) => url === '${path}/${detailed.id}'
      ? new Promise((resolve, reject) => {
        window.releaseOldDetail = async (fails) => {
          if (fails) reject(new TypeError('Falha de rede simulada.'));
          else {
            const response = await fetchReal(url);
            resolve(new Response(await response.text(), { status: response.status }));
          }
          await new Promise(done => setTimeout(done, 0));
        };
      })
      : fetchReal(url, options);
  })()`);
  for (const fails of [false, true]) {
    await evaluate(`${controls}[0].click()`);
    assert.equal(await status(), loading);
    assert.equal(await content(), null);
    await press('Escape', 27);
    assert.equal(await focusIs(`${controls}[0]`), true);
    await evaluate(`${controls}[1].click()`);
    await until(async () => (await content())?.name === simple.name, 'O segundo item deve ser apresentado.');
    const beforeLateResponse = await content();
    await evaluate(`window.releaseOldDetail(${fails})`);
    assert.equal(requests.at(-1), `${path}/${fails ? simple.id : detailed.id}`);
    assert.deepEqual(await content(), beforeLateResponse);
    assert.equal(await status(), '');
    assert.equal(await evaluate(`${retryButton}.checkVisibility()`), false);
    await evaluate(`${closeButton}.click()`);
  }
});
