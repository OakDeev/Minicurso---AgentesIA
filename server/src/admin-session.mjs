import { sessionSeconds, validCredentials } from './admin-store.mjs';
import { parseProductValue, validateProduct } from './admin-products.mjs';

const cookieName = 'loja_admin_session';
const endpoint = '/api/admin/session';
const productsEndpoint = '/api/admin/products';
const credentialsError = ['invalid_credentials', 'Usuário ou senha inválidos.'];
const sessionError = ['unauthorized', 'A sessão administrativa não está ativa.'];
const bodyError = ['invalid_input', 'Informe um usuário e uma senha válidos.'];
const originError = ['invalid_origin', 'Origem da solicitação inválida.'];

export function apiJson(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

export function apiError(response, status, [code, message]) {
  apiJson(response, status, { error: { code, message } });
}

function requestToken(request) {
  const cookies = (request.headers.cookie ?? '').split(';').map((cookie) => cookie.trim());
  const tokens = cookies.filter((cookie) => cookie.startsWith(`${cookieName}=`));
  if (tokens.length !== 1) return null;
  const token = tokens[0].slice(cookieName.length + 1);
  return /^[\w-]{43}$/.test(token) ? token : null;
}

function sessionCookie(value, maxAge, secure) {
  return `${cookieName}=${value}; Path=/api/admin; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
}

function allowedOrigin(request, origin) {
  const site = request.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const sent = request.headers.origin;
  if (sent === undefined) return true;
  if (origin) return sent === origin;
  const port = request.socket.localPort;
  const suffix = port === 80 ? '' : `:${port}`;
  return sent === `http://127.0.0.1${suffix}` || sent === `http://localhost${suffix}`;
}

async function readJson(request, maxBodyBytes, reviver) {
  const type = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (type !== 'application/json' || Number(request.headers['content-length']) > maxBodyBytes) return null;

  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBodyBytes) return null;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)), reviver);
  } catch {
    return null;
  }
}

export function createAdminSessionHandler({ store, origin, secure, now }) {
  function rejectBlocked(response, blockedUntil, time) {
    if (!blockedUntil || blockedUntil <= time) return false;
    response.setHeader('Retry-After', Math.ceil((blockedUntil - time) / 1000));
    apiError(response, 429, ['too_many_attempts', 'Muitas tentativas de acesso. Tente novamente mais tarde.']);
    return true;
  }

  async function signIn(request, response) {
    const address = request.socket.remoteAddress;
    let time = now();
    if (rejectBlocked(response, store.loginBlockedUntil(address, time), time)) return;
    const credentials = await readJson(request, 8192);
    if (!validCredentials(credentials)) return apiError(response, 400, bodyError);
    time = now();
    if (rejectBlocked(response, store.loginBlockedUntil(address, time), time)) return;

    const salt = await store.verifyCredentials(credentials);
    time = now();
    const { token, blockedUntil } = store.completeLogin(address, salt, time);
    if (rejectBlocked(response, blockedUntil, time)) return;
    if (!token) return apiError(response, 401, credentialsError);
    response.writeHead(204, { 'Set-Cookie': sessionCookie(token, sessionSeconds, secure) }).end();
  }

  async function createProduct(request, response, token) {
    const { error, product } = validateProduct(await readJson(request, 64 * 1024, parseProductValue));
    if (error) return apiError(response, 400, error);
    const created = store.createProduct(token, now(), product);
    if (!created) return apiError(response, 401, sessionError);
    return apiJson(response, 201, created);
  }

  async function handleProducts(request, response, token, pathId) {
    const creating = pathId === undefined && request.method === 'POST';
    if (creating && !allowedOrigin(request, origin)) return apiError(response, 401, originError);
    if (!store.hasSession(token, now())) return apiError(response, 401, sessionError);
    if (!allowedOrigin(request, origin)) return apiError(response, 403, originError);
    if (creating) return createProduct(request, response, token);
    if (pathId === undefined && request.method === 'GET') return apiJson(response, 200, store.listOwnProducts());
    if (pathId !== undefined && request.method === 'PATCH') {
      const notFound = ['not_found', 'Produto próprio não encontrado.'];
      let id;
      try {
        id = decodeURIComponent(pathId);
      } catch {
        return apiError(response, 404, notFound);
      }
      const changes = await readJson(request, 64 * 1024, parseProductValue);
      const result = store.updateProduct(token, now(), id, changes);
      if (result.unauthorized) return apiError(response, 401, sessionError);
      if (result.notFound) return apiError(response, 404, notFound);
      if (result.error) return apiError(response, 400, result.error);
      return apiJson(response, 200, result.product);
    }
    response.setHeader('Allow', pathId === undefined ? 'GET, POST' : 'PATCH');
    return apiError(response, 405, ['method_not_allowed', 'Método não permitido.']);
  }

  return async function handleAdmin(request, response, path) {
    response.setHeader('Cache-Control', 'no-store');
    const productId = /^\/api\/admin\/products\/([^/]+)$/.exec(path)?.[1];
    if (path === productsEndpoint || productId !== undefined) {
      return handleProducts(request, response, requestToken(request), productId);
    }
    if (path !== endpoint) return apiError(response, 404, ['not_found', 'Recurso não encontrado.']);
    if (!allowedOrigin(request, origin)) return apiError(response, 401, originError);

    const token = requestToken(request);
    switch (request.method) {
      case 'POST':
        return signIn(request, response);
      case 'GET':
        if (!store.hasSession(token, now())) return apiError(response, 401, sessionError);
        return apiJson(response, 200, { authenticated: true });
      case 'DELETE':
        if (!store.revokeSession(token, now())) return apiError(response, 401, sessionError);
        return response.writeHead(204, { 'Set-Cookie': sessionCookie('', 0, secure) }).end();
      default:
        response.setHeader('Allow', 'GET, POST, DELETE');
        return apiError(response, 405, ['method_not_allowed', 'Método não permitido.']);
    }
  };
}
