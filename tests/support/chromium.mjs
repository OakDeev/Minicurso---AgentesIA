import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';

export function openBrowser(profile) {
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
