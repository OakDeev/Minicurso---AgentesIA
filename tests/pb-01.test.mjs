import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';

const viewportWidths = [375, 768, 1440];
const notice = 'O canal de compra ou contato ainda será definido.';
const pageUrl = new URL('../client/index.html', import.meta.url).href;

function openBrowser(profile) {
  const browser = process.env.CHROME_PATH ?? [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find(existsSync) ?? 'chromium';

  const processHandle = spawn(browser, [
    '--headless', '--disable-gpu', '--no-first-run', '--disable-background-networking',
    '--remote-debugging-pipe', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', process.env.PB01_TRACE ? 'inherit' : 'ignore', 'pipe', 'pipe'] });
  const closed = once(processHandle, 'close');
  void closed.catch(() => {});
  const pending = new Map();
  let nextId = 0;
  let buffer = '';

  processHandle.stdio[4].setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\0')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (process.env.PB01_TRACE && message.method?.startsWith('Page.')) console.error(message.method, message.params);
      const request = pending.get(message.id);
      if (!request) continue;
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    }
  }).on('error', () => {});

  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Sem resposta do navegador para ${method}.`));
      }, 5000);
      pending.set(id, {
        resolve: (value) => { clearTimeout(timeout); resolve(value); },
        reject: (error) => { clearTimeout(timeout); reject(error); },
      });
      const input = processHandle.stdio[3];
      input.write(JSON.stringify({ id, method, params, sessionId }) + '\0', (error) => {
        if (error && pending.has(id)) {
          pending.get(id).reject(error);
          pending.delete(id);
        }
      });
    });
  }

  return { send, processHandle, closed };
}

function inspectPage() {
  const content = [...document.querySelectorAll('main h1, main h2, main p, footer p')];
  const luminance = (color) => {
    const [r, g, b] = color.match(/[\d.]+/g).map((value) => {
      const channel = Number(value) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  return {
    lang: document.documentElement.lang,
    width: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
    controls: document.querySelectorAll('main a, main button, main form, main [tabindex]').length,
    blocks: content.map((element) => {
      const styles = getComputedStyle(element);
      let background = element;
      while (background && getComputedStyle(background).backgroundColor === 'rgba(0, 0, 0, 0)') {
        background = background.parentElement;
      }
      const light = luminance(styles.color);
      const dark = luminance(background ? getComputedStyle(background).backgroundColor : 'rgb(255, 255, 255)');
      const range = document.createRange();
      range.selectNodeContents(element);
      const box = range.getBoundingClientRect();
      let clipped = false;
      for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
        const { overflowX, overflowY } = getComputedStyle(ancestor);
        const rect = ancestor.getBoundingClientRect();
        clipped ||= (overflowX !== 'visible' && (box.left < rect.left || box.right > rect.right))
          || (overflowY !== 'visible' && (box.top < rect.top || box.bottom > rect.bottom));
      }
      return {
        text: element.innerText,
        visible: element.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
        clipped,
        left: box.left, right: box.right, top: box.top, bottom: box.bottom,
        ratio: (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05),
        minimum: parseFloat(styles.fontSize) >= 24
          || (parseFloat(styles.fontSize) >= 18.67 && Number(styles.fontWeight) >= 700) ? 3 : 4.5,
      };
    }),
  };
}

test('PB-01 apresenta a loja e o canal pendente nas três larguras', async () => {
  const temp = await realpath(tmpdir());
  const profile = await mkdtemp(join(temp, 'pb01-browser-'));
  const { send, processHandle, closed } = openBrowser(profile);
  try {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method, params) => send(method, params, sessionId);
    const evaluate = async (expression) => {
      const { result, exceptionDetails } = await page('Runtime.evaluate', {
        expression, awaitPromise: true, returnByValue: true,
      });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    if (process.env.PB01_TRACE) {
      await page('Page.enable');
      console.error('Antes da navegação:', await evaluate('location.href'));
    }
    const navigation = await page('Page.navigate', { url: pageUrl });
    assert.equal(navigation.errorText, undefined, 'A página inicial precisa abrir.');

    for (const width of viewportWidths) {
      await page('Emulation.setDeviceMetricsOverride', {
        width, height: 900, deviceScaleFactor: 1, mobile: width === 375,
      });
      if (process.env.PB01_TRACE) console.error('Estado inicial:', await evaluate('[location.href, document.readyState, document.title]'));
      const result = await evaluate(`(async () => {
        if (document.readyState !== 'complete') {
          await new Promise(resolve => window.addEventListener('load', resolve, {once: true}));
        }
        return (${inspectPage.toString()})();
      })()`);
      const navigation = await evaluate(`(() => {
        const header = document.querySelector('body > header');
        const nav = header?.querySelector('nav');
        return { brand: header?.innerText, label: nav?.getAttribute('aria-label'),
          links: [...(nav?.querySelectorAll('a') ?? [])].map(a => {
            const box = a.getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(a);
            const textBox = range.getBoundingClientRect();
            let clipped = false;
            for (let parent = a.parentElement; parent; parent = parent.parentElement) {
              const style = getComputedStyle(parent);
              const rect = parent.getBoundingClientRect();
              clipped ||= (style.overflowX !== 'visible' && (textBox.left < rect.left || textBox.right > rect.right))
                || (style.overflowY !== 'visible' && (textBox.top < rect.top || textBox.bottom > rect.bottom));
            }
            return { text: a.innerText, href: a.hash, visible: a.checkVisibility(),
              left: box.left, right: box.right, top: box.top, bottom: box.bottom, clipped };
          }) };
      })()`);
      assert.match(navigation.brand ?? '', /Loja Exemplo/);
      assert.match(navigation.brand ?? '', /provisóri/i);
      assert.ok(navigation.label, 'A navegação deve ter um nome acessível.');
      assert.deepEqual(navigation.links.map(({ text, href }) => [text, href]), [
        ['Início', '#inicio'], ['Produtos', '#produtos'], ['Sobre', '#sobre'], ['Contato', '#contato'],
      ]);
      for (const [index, link] of navigation.links.entries()) {
        assert.ok(link.visible && !link.clipped && link.left >= 0 && link.right <= width && link.bottom > link.top,
          `Link visível e sem corte em ${width}px: ${link.text}`);
        for (const other of navigation.links.slice(0, index)) {
          assert.ok(link.right <= other.left || link.left >= other.right || link.bottom <= other.top || link.top >= other.bottom,
            `Links sem sobreposição: ${link.text} e ${other.text}.`);
        }
      }
      const products = await evaluate(`(() => {
        const section = document.querySelector('#produtos');
        return section && { notice: section.innerText, cards: [...section.querySelectorAll('li')].map(card => {
          const image = card.querySelector('img');
          const box = card.getBoundingClientRect();
          return { name: card.querySelector('h3')?.innerText, description: card.querySelector('p')?.innerText,
            alt: image?.alt, loaded: image?.complete && image.naturalWidth > 0,
            width: image?.getAttribute('width'), height: image?.getAttribute('height'),
            left: box.left, right: box.right };
        }) };
      })()`);
      assert.ok(products, 'Product section must exist');
      assert.match(products.notice, /ilustrativ/i);
      assert.match(products.notice, /Uma seleção para conhecer/i);
      assert.ok(products.notice.includes('Esta seleção é ilustrativa. Os produtos não estão disponíveis para compra.'));
      assert.ok(products.cards.length >= 2, 'At least two products');
      for (const card of products.cards) {
        assert.ok(card.name && card.description && card.alt && card.loaded && card.width && card.height,
          'Each product has a name, description and loaded accessible image');
        assert.ok(card.left >= 0 && card.right <= width, 'Card fits viewport');
      }
      const contact = await evaluate(`(() => {
        const section = document.querySelector('#contato');
        const footer = document.querySelector('body > footer');
        return {
          heading: section?.querySelector('h2')?.innerText,
          notice: section?.innerText,
          footer: footer?.innerText,
          controls: (section?.querySelectorAll('a, button, form, [tabindex]').length ?? 0)
            + (footer?.querySelectorAll('a, button, form, [tabindex]').length ?? 0),
        };
      })()`);
      assert.ok(contact.heading, 'A área de contato deve ter um título.');
      assert.ok(contact.notice.includes(notice), 'A área de contato deve informar a situação do canal.');
      assert.match(contact.footer ?? '', /Loja Exemplo/);
      assert.match(contact.footer ?? '', /provisóri/i);
      assert.equal(contact.controls, 0, 'Não deve haver controles de contato fictícios.');
      const about = await evaluate(`(() => {
        const section = document.querySelector('#sobre');
        return section && { heading: section.querySelector('h2')?.innerText, text: section.innerText,
          description: [...section.querySelectorAll('p')].find(p => !/provisóri/i.test(p.innerText))?.innerText };
      })()`);
      assert.ok(about?.heading, 'A seção institucional deve ter um título.');
      assert.match(about.text, /provisóri/i, 'O conteúdo institucional deve ser identificado como provisório.');
      assert.ok(about.description?.trim(), 'A seção deve apresentar informações sobre a loja além do aviso provisório.');
      assert.equal(result.lang, 'pt-BR');
      assert.ok(result.width <= width && result.width >= width - 20, 'Viewport width allows for a vertical scrollbar');
      assert.equal(result.scrollWidth, result.width, 'A página não deve rolar horizontalmente.');
      assert.equal(result.controls, 0, 'A chamada provisória não deve oferecer controles.');
      assert.ok(result.blocks.some(({ text }) => text === 'Loja Exemplo'));
      assert.ok(result.blocks.some(({ text }) => /marca e proposta provisórias/i.test(text)));
      assert.ok(result.blocks.some(({ text }) => text === notice));
      for (const [index, block] of result.blocks.entries()) {
        const { text, visible, clipped, left, right, top, bottom, ratio, minimum } = block;
        assert.ok(visible && text.trim() && right > left && bottom > top, `Texto visível em ${width}px: ${text}`);
        assert.ok(!clipped && left >= 0 && right <= width && top >= 0, `Texto sem corte em ${width}px: ${text}`);
        for (const other of result.blocks.slice(0, index)) {
          assert.ok(right <= other.left || left >= other.right || bottom <= other.top || top >= other.bottom,
            `Texto sem sobreposição em ${width}px: ${text}`);
        }
        assert.ok(ratio >= minimum, `Contraste de ${ratio.toFixed(2)}:1 em ${width}px: ${text}`);
      }
      const { nodes } = await page('Accessibility.getFullAXTree');
      assert.ok(nodes.some(({ role, name, ignored }) => !ignored && role?.value === 'navigation' && name?.value === navigation.label));
      for (const { text } of navigation.links) {
        assert.ok(nodes.some(({ role, name, ignored }) => !ignored && role?.value === 'link' && name?.value === text),
          `Link acessível: ${text}`);
      }
      assert.ok(nodes.some(({ role }) => role?.value === 'main'));
      assert.ok(nodes.some(({ role, ignored }) => !ignored && role?.value === 'contentinfo'), 'O rodapé deve estar acessível.');
      const headings = nodes.filter(({ role, ignored }) => !ignored && role?.value === 'heading');
      assert.deepEqual(headings.slice(0, 2).map(({ properties }) => properties.find(({ name }) => name === 'level')?.value?.value), [1, 2]);
      const callout = headings[1].name?.value;
      assert.equal(callout, 'Como comprar ou falar com a loja');
      const byId = new Map(nodes.map((node) => [node.nodeId, node]));
      function readText(node) {
        if (node.role?.value === 'StaticText') return [node.name?.value];
        return (node.childIds ?? []).flatMap((id) => readText(byId.get(id)));
      }
      const visibleText = readText(nodes.find(({ role }) => role?.value === 'main'));
      const contactRegion = nodes.find(({ role, name, ignored }) => !ignored && role?.value === 'region' && name?.value === contact.heading);
      const aboutRegion = nodes.find(({ role, name, ignored }) => !ignored && role?.value === 'region' && name?.value === about.heading);
      assert.ok(aboutRegion, 'A seção institucional deve estar acessível com seu título.');
      const aboutAccessibleText = readText(aboutRegion).join(' ');
      assert.ok(aboutAccessibleText.includes(about.description), 'A descrição da loja deve estar acessível.');
      assert.match(aboutAccessibleText, /provisóri/i, 'O aviso provisório deve estar acessível.');
      const footerNode = nodes.find(({ role, ignored }) => !ignored && role?.value === 'contentinfo');
      assert.ok(contactRegion, 'A área de contato deve estar acessível com seu título.');
      const contactHeading = headings.find(({ name }) => name?.value === contact.heading);
      assert.equal(contactHeading?.properties.find(({ name }) => name === 'level')?.value?.value, 2,
        'O título de contato deve manter o segundo nível na hierarquia.');
      assert.ok(readText(contactRegion).includes(notice), 'O aviso de contato deve estar acessível.');
      const footerText = readText(footerNode).join(' ');
      assert.match(footerText, /Loja Exemplo/);
      assert.match(footerText, /provisóri/i);
      const allText = readText(nodes.find(({ role }) => role?.value === 'RootWebArea'));
      assert.ok(allText.lastIndexOf(notice) < allText.findLastIndex((text) => text.includes('Loja Exemplo')),
        'O rodapé deve vir após o contato na ordem de leitura.');
      const titleIndex = visibleText.indexOf(headings[0].name?.value);
      const calloutIndex = visibleText.indexOf(callout);
      const provisionalIndex = visibleText.findIndex((text) => /marca e proposta provisórias/i.test(text));
      assert.ok(titleIndex >= 0 && provisionalIndex > titleIndex + 1 && calloutIndex > provisionalIndex,
        'O texto de apoio deve ser lido entre o título e o aviso de conteúdo provisório.');
      assert.equal(visibleText[calloutIndex + 1], notice);

      if (process.env.PB01_SCREENSHOTS) {
        const { data } = await page('Page.captureScreenshot', { format: 'png' });
        await writeFile(join(process.env.PB01_SCREENSHOTS, `pb01-${width}.png`), Buffer.from(data, 'base64'));
      }
      await evaluate("document.body.setAttribute('tabindex', '-1'); document.body.focus(); document.body.removeAttribute('tabindex')");
      for (const { text } of navigation.links) {
        await page('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await page('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        assert.equal(await evaluate('document.activeElement.innerText'), text, `Tab alcança ${text}.`);
      }
      for (const { text, href } of navigation.links) {
        await evaluate(`document.querySelector(${JSON.stringify(`a[href="${href}"]`)}).focus()`);
        const focus = await evaluate(`(() => {
          const element = document.activeElement;
          const style = getComputedStyle(element);
          let parent = element;
          while (parent && getComputedStyle(parent).backgroundColor === 'rgba(0, 0, 0, 0)') parent = parent.parentElement;
          const luminance = color => {
            const channels = color.match(/[\\d.]+/g).map(Number);
            if (channels.length > 3 && channels[3] < 1) return null;
            const rgb = channels.slice(0, 3).map(value => {
              const c = value / 255;
              return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
          };
          const foreground = luminance(style.outlineColor);
          const background = luminance(getComputedStyle(parent).backgroundColor);
          const contrast = foreground === null ? 0 : (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
          return { text: element.innerText, outline: parseFloat(style.outlineWidth), style: style.outlineStyle, contrast };
        })()`);
        assert.equal(focus.text, text);
        assert.ok(focus.outline > 0 && focus.style !== 'none' && focus.contrast >= 3, `Foco visível em ${text}.`);
        await page('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        await page('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        const destination = await evaluate(`(() => {
          const target = document.querySelector(${JSON.stringify(href)});
          const box = target?.getBoundingClientRect();
          return { hash: location.hash, visible: !!box && box.bottom > 0 && box.top < innerHeight,
            heading: target?.querySelector('h1, h2')?.innerText };
        })()`);
        assert.equal(destination.hash, href, `Destino de ${text}.`);
        assert.ok(destination.visible, `Seção de ${text} visível após Enter.`);
        assert.equal(destination.heading, {
          'Início': 'Produtos para o dia a dia', 'Produtos': 'Produtos de exemplo',
          'Sobre': 'Sobre a loja', 'Contato': 'Contato',
        }[text], `Conteúdo da seção de ${text}.`);
      }
      await evaluate('window.scrollTo(0, 0)');
    }

    const callout = await evaluate(`(() => {
      const box = document.querySelector('main h2').getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    })()`);
    const pageState = '[location.href, document.body.innerText]';
    const beforeClick = await evaluate(pageState);
    const { targetInfos } = await send('Target.getTargets');
    await page('Input.dispatchMouseEvent', { type: 'mousePressed', ...callout, button: 'left', clickCount: 1 });
    await page('Input.dispatchMouseEvent', { type: 'mouseReleased', ...callout, button: 'left', clickCount: 1 });
    assert.deepEqual(await evaluate(pageState), beforeClick, 'Clicar na chamada não altera a página.');
    assert.equal((await send('Target.getTargets')).targetInfos.length, targetInfos.length,
      'Clicar na chamada não abre outra página.');
    await page('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    assert.notEqual(await evaluate('document.activeElement.closest(".next-step") !== null'), true,
      'A chamada provisória não recebe foco pelo teclado.');
  } finally {
    processHandle.kill();
    await closed.catch(() => {});
    const resolved = await realpath(profile);
    if (dirname(resolved) === temp && basename(resolved).startsWith('pb01-browser-')) {
      await rm(resolved, { recursive: true, force: true, maxRetries: 3 });
    }
  }
});
