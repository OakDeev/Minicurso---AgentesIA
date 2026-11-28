import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createAdminSessionHandler, apiError, apiJson } from './admin-session.mjs';
import { openAdminStore } from './admin-store.mjs';

const client = new URL('../../client/', import.meta.url);
const staticFiles = new Map([
  ['/index.html', 'text/html; charset=utf-8'],
  ['/admin.html', 'text/html; charset=utf-8'],
  ['/css/styles.css', 'text/css; charset=utf-8'],
  ['/css/admin.css', 'text/css; charset=utf-8'],
  ['/js/produtos.js', 'text/javascript; charset=utf-8'],
  ['/js/admin.js', 'text/javascript; charset=utf-8'],
  ['/images/bolsa.svg', 'image/svg+xml'],
  ['/images/caderno.svg', 'image/svg+xml'],
  ['/images/caneca.svg', 'image/svg+xml'],
]);

async function serveClient(request, response, pathname) {
  const path = pathname === '/' ? '/index.html' : pathname;
  const type = staticFiles.get(path);
  if (!type || !['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Página não encontrada.');
    return;
  }

  const content = await readFile(new URL(path.slice(1), client));
  response.writeHead(200, { 'Content-Type': type, 'Content-Length': content.length });
  response.end(request.method === 'HEAD' ? undefined : content);
}

export function createStoreServer({ databasePath, origin, secure = false, now = Date.now } = {}) {
  const store = openAdminStore(databasePath);
  const handleAdmin = createAdminSessionHandler({ store, origin, secure, now });
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const path = new URL(request.url, 'http://localhost').pathname;
      const productDetail = /^\/api\/products\/([^/]+)$/u.exec(path);
      if (path === '/api/products' || productDetail) {
        response.setHeader('Cache-Control', 'no-store');
        if (request.method !== 'GET') {
          response.setHeader('Allow', 'GET');
          return apiError(response, 405, ['method_not_allowed', 'Método não permitido.']);
        }
        if (!productDetail) return apiJson(response, 200, store.listActiveProducts());
        const product = store.getActiveProduct(productDetail[1]);
        if (!product) return apiError(response, 404, ['product_not_found', 'Produto não encontrado.']);
        return apiJson(response, 200, product);
      } else if (path.startsWith('/api/')) {
        await handleAdmin(request, response, path);
      } else {
        if (path === '/admin.html') {
          response.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
        }
        await serveClient(request, response, path);
      }
    } catch {
      if (response.headersSent) response.destroy();
      else apiJson(response, 500, { error: { code: 'internal_error', message: 'Não foi possível concluir a solicitação.' } });
    } finally {
      request.resume();
    }
  });
  server.once('close', () => store.close());
  return server;
}

if (import.meta.main) {
  try {
    const secure = process.env.NODE_ENV === 'production';
    const configOrigin = process.env.LOJA_ORIGIN;
    const origin = configOrigin ? new URL(configOrigin) : null;
    if ((origin && configOrigin !== origin.origin) || (secure && origin?.protocol !== 'https:')) {
      throw new Error('Origem inválida.');
    }
    const server = createStoreServer({ databasePath: process.env.LOJA_DB_PATH, origin: origin?.origin, secure });
    server.on('error', () => {
      process.stderr.write('Não foi possível iniciar a loja. Verifique a porta configurada.\n');
      process.exitCode = 1;
    });
    server.listen(Number(process.env.PORT ?? 3000), '127.0.0.1', () => {
      process.stdout.write(`Loja disponível em ${origin?.origin ?? `http://127.0.0.1:${server.address().port}`}.\n`);
    });
  } catch {
    process.stderr.write('Não foi possível iniciar a loja. Verifique o banco, a porta e a origem configurados.\n');
    process.exitCode = 1;
  }
}
