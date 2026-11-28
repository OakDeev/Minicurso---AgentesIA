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

const loading = 'Carregando produtos…';
const empty = 'Nenhum produto disponível no momento.';
const failure = 'Não foi possível carregar os produtos.';
const widths = [375, 768, 1440];
const older = { name: 'Caderno', description: 'Capa de papel reciclado.' };
const free = { name: 'Amostra', description: 'Disponível gratuitamente.', priceCents: 0 };
const latest = {
  name: '<em>Caneca</em> ' + 'a'.repeat(160),
  description: '<strong>Caneca de cerâmica</strong> ' + 'b'.repeat(200),
  priceCents: 1234,
  imageUrl: 'https://catalog.example/caneca.svg',
  imageAlt: 'Caneca azul com alça branca',
};

test('PB-09 consulta e apresenta o catálogo de produtos próprios no navegador', { timeout: 30_000 }, async (t) => {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'pb09-browser-'));
  const databasePath = join(directory, 'test.sqlite');
  const server = createStoreServer({ databasePath });
  let browser;
  let requests = 0;
  let interceptCatalog;
  const [handleRequest] = server.listeners('request');
  server.removeListener('request', handleRequest);
  server.on('request', (request, response) => {
    if (request.method === 'GET' && request.url === '/api/products') {
      requests++;
      if (interceptCatalog) return interceptCatalog(request, response);
    }
    return handleRequest(request, response);
  });
  t.after(async () => {
    if (browser) {
      browser.processHandle.kill();
      await browser.closed.catch(() => {});
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    const path = await realpath(directory);
    if (dirname(path) === temp && basename(path).startsWith('pb09-browser-')) {
      await rm(path, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  browser = openBrowser(join(directory, 'profile'));
  const { send } = browser;
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page('Network.enable');
  await page('Network.setBlockedURLs', { urls: ['*://catalog.example/*', '*://fonts.googleapis.com/*'] });

  async function evaluate(expression) {
    const { result, exceptionDetails } = await page('Runtime.evaluate', { expression, returnByValue: true });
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

  const status = () => evaluate('document.querySelector("#produtos [role=status]")?.textContent.trim()');
  const cards = () => evaluate(`[...document.querySelectorAll('#produtos li')].map((card) => ({
    name: card.querySelector('h3').textContent,
    description: card.querySelector('p').textContent,
    origin: card.textContent.includes('Produto próprio'),
    prices: card.innerText.match(/R\\$\\s[\\d.,]+/g)?.map(price => price.replace(/\\s/g, ' ')) ?? [],
    image: [...card.querySelectorAll('img')].map(image => [image.getAttribute('src'), image.alt]),
    markup: Boolean(card.querySelector('em, strong')),
  }))`);
  const press = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) {
      const text = type === 'keyDown' && key === 'Enter' ? '\r' : undefined;
      await page('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode, text });
    }
  };
  const navigate = async (path) => {
    assert.equal((await page('Page.navigate', { url: base + path })).errorText, undefined);
  };
  const setViewport = (width) => page('Emulation.setDeviceMetricsOverride', {
    width, height: 900, deviceScaleFactor: 1, mobile: width === 375,
  });
  const statusFits = () => evaluate(`(() => {
    const status = document.querySelector('#produtos [role="status"]');
    const range = document.createRange();
    range.selectNodeContents(status);
    const { left, right, width, height } = range.getBoundingClientRect();
    const { clientWidth, scrollWidth } = document.documentElement;
    return status.checkVisibility() && left >= 0 && right <= clientWidth && width > 0 && height > 0
      && clientWidth === scrollWidth;
  })()`);

  let release;
  for (const width of widths) {
    release = undefined;
    interceptCatalog = (request, response) => {
      release = () => handleRequest(request, response);
    };
    await setViewport(width);
    await navigate('/');
    await until(() => release, 'A página inicial deve consultar GET /api/products.');
    assert.equal(await status(), loading);
    assert.equal(await statusFits(), true, `Carregamento legível em ${width}px.`);
    assert.deepEqual(await cards(), []);
    const { nodes } = await page('Accessibility.getFullAXTree');
    assert.ok(nodes.some(({ ignored, role, childIds }) => !ignored && role?.value === 'status'
      && nodes.some(({ nodeId, name }) => childIds?.includes(nodeId) && name?.value === loading)));
    interceptCatalog = undefined;
    await release();
    await until(async () => await status() === empty, 'O catálogo vazio deve ser anunciado.');
    assert.equal(await statusFits(), true, `Catálogo vazio legível em ${width}px.`);
    assert.deepEqual(await cards(), []);
    assert.equal(await evaluate('document.querySelector("#produtos button").checkVisibility()'), false);
  }
  assert.equal((await fetch(`${base}/data/produtos.js`)).status, 404);

  const account = { username: 'equipe', password: 'senha para o teste do catálogo público' };
  const store = openAdminStore(databasePath);
  try {
    await store.setAccount(account);
  } finally {
    store.close();
  }
  const session = await fetch(`${base}/api/admin/session`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(account),
  });
  assert.equal(session.status, 204);
  const headers = { Cookie: session.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json' };
  const adminProducts = `${base}/api/admin/products`;
  for (const product of [older, free, latest]) {
    const response = await fetch(adminProducts, { method: 'POST', headers, body: JSON.stringify(product) });
    assert.equal(response.status, 201);
  }
  const unavailable = await fetch(adminProducts, {
    method: 'POST', headers, body: JSON.stringify({ name: 'Indisponível', description: 'Produto desativado.' }),
  });
  assert.equal(unavailable.status, 201);
  const expectedCards = [
    { name: 'Indisponível', description: 'Produto desativado.', prices: [], image: [] },
    { name: latest.name, description: latest.description, prices: ['R$ 12,34'], image: [[latest.imageUrl, latest.imageAlt]] },
    { ...free, prices: ['R$ 0,00'], image: [] },
    { ...older, prices: [], image: [] },
  ].map(({ name, description, prices, image }) => ({ name, description, prices, image, origin: true, markup: false }));
  await navigate('/index.html');
  await until(async () => (await cards()).length === 4, 'O catálogo deve exibir os quatro produtos ativos.');
  assert.deepEqual(await cards(), expectedCards);
  assert.equal(await status(), '');
  const { id } = await unavailable.json();
  assert.equal((await fetch(`${adminProducts}/${id}`, {
    method: 'PATCH', headers, body: JSON.stringify({ status: 'inativo' }),
  })).status, 200);

  for (const width of widths) {
    await setViewport(width);
    await navigate('/index.html');
    await until(async () => (await cards()).length === 3, 'A vitrine deve refletir a desativação.');
    assert.deepEqual(await cards(), expectedCards.slice(1));
    assert.equal(await evaluate(`(() => {
      const { clientWidth, scrollWidth } = document.documentElement;
      const contents = [...document.querySelectorAll('#produtos h2, #produtos li h3, #produtos li p')];
      return clientWidth === scrollWidth && contents.every(element => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const { left, right } = range.getBoundingClientRect();
        return element.checkVisibility() && left >= 0 && right <= clientWidth && element.scrollWidth <= element.clientWidth;
      });
    })()`), true, `Catálogo legível e sem rolagem horizontal em ${width}px.`);
  }
  const { nodes } = await page('Accessibility.getFullAXTree');
  for (const [selector, label] of [
    ['nav a[href="#produtos"]', 'produtos'],
    ['main a[href="#produtos"]', 'conheça os produtos'],
  ]) {
    assert.ok(nodes.some(({ ignored, role, name }) => !ignored && role?.value === 'link'
      && name?.value?.toLocaleLowerCase('pt-BR') === label), `Link com nome acessível: ${label}.`);
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
    await press('Enter', 13);
    assert.equal(await evaluate('location.hash'), '#produtos');
    await until(() => evaluate(`(() => {
      const { top, bottom } = document.querySelector('#produtos h2').getBoundingClientRect();
      return top >= 0 && bottom < innerHeight;
    })()`),
      'O link deve levar o visitante à seção Produtos.');
    await navigate('/index.html');
    await until(async () => (await cards()).length === 3, 'A vitrine deve voltar a exibir produtos.');
  }

  const failures = [
    (_request, response) => response.writeHead(503).end(),
    (_request, response) => response.destroy(),
    (_request, response) => response.writeHead(200, { 'Content-Type': 'application/json' }).end('{'),
    (_request, response) => response.writeHead(200, { 'Content-Type': 'application/json' }).end('[null]'),
  ];
  for (const [index, fail] of failures.entries()) {
    const width = widths[index % widths.length];
    await setViewport(width);
    interceptCatalog = fail;
    await navigate('/');
    await until(async () => await status() === failure, 'A falha da API deve ser anunciada.');
    assert.equal(await statusFits(), true, `Mensagem de falha legível em ${width}px.`);
    assert.deepEqual(await cards(), []);
    const { nodes } = await page('Accessibility.getFullAXTree');
    assert.ok(nodes.some(({ ignored, role, name }) => !ignored && role?.value === 'button' && name?.value === 'Tentar novamente'));

    await evaluate(`document.querySelector('main a[href="#produtos"]').focus()`);
    await press('Tab', 9);
    assert.equal(await evaluate(`(() => {
      const button = document.querySelector('#produtos button');
      const style = getComputedStyle(button);
      let background = button.parentElement;
      while (getComputedStyle(background).backgroundColor === 'rgba(0, 0, 0, 0)' && background.parentElement) {
        background = background.parentElement;
      }
      const luminance = color => {
        const [r, g, b, alpha] = color.match(/[\\d.]+/g).map(Number);
        if (alpha !== undefined && alpha < 1) return NaN;
        const linear = value => {
          const channel = value / 255;
          return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
      };
      const foreground = luminance(style.outlineColor);
      const surfaceColor = getComputedStyle(background).backgroundColor;
      const surface = luminance(surfaceColor === 'rgba(0, 0, 0, 0)' ? 'rgb(255, 255, 255)' : surfaceColor);
      const contrast = (Math.max(foreground, surface) + 0.05) / (Math.min(foreground, surface) + 0.05);
      const { left, right } = button.getBoundingClientRect();
      return button === document.activeElement && button.checkVisibility() && parseFloat(style.outlineWidth) > 0
        && style.outlineStyle !== 'none' && contrast >= 3 && left >= 0 && right <= document.documentElement.clientWidth
        && document.documentElement.scrollWidth === document.documentElement.clientWidth;
    })()`), true, `Botão acessível e com foco visível em ${width}px.`);
    release = undefined;
    interceptCatalog = (request, response) => {
      release = index === 0
        ? () => response.writeHead(200, { 'Content-Type': 'application/json' }).end('[]')
        : () => handleRequest(request, response);
    };
    const beforeRetry = requests;
    await press('Enter', 13);
    await until(() => release, 'Tentar novamente deve consultar a API.');
    assert.equal(await status(), loading);
    assert.deepEqual(await cards(), []);
    interceptCatalog = undefined;
    await release();
    if (index === 0) {
      await until(async () => await status() === empty, 'A nova tentativa deve substituir a falha pelo estado vazio.');
      assert.deepEqual(await cards(), []);
    } else {
      await until(async () => (await cards()).length === 3, 'A nova tentativa deve substituir a falha por produtos.');
      assert.equal(await status(), '');
      assert.deepEqual(await cards(), expectedCards.slice(1));
    }
    assert.equal(requests, beforeRetry + 1);
  }

  interceptCatalog = (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([
      { ...latest, imageUrl: '/images/caneca.svg' },
    ]));
  };
  await navigate('/index.html');
  await until(() => evaluate(`(() => {
    const image = document.querySelector('#produtos li img');
    return image?.complete && image.naturalWidth > 0 && image.checkVisibility();
  })()`), 'A imagem do produto deve carregar e ficar visível no cartão.');
  const { nodes: imageNodes } = await page('Accessibility.getFullAXTree');
  assert.ok(imageNodes.some(({ ignored, role, name }) => !ignored && role?.value === 'image'
    && name?.value === latest.imageAlt));
});
