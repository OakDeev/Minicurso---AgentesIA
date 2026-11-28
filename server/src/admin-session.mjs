import { sessionSeconds, validCredentials } from './admin-store.mjs';

const cookieName = 'loja_admin_session';
const endpoint = '/api/admin/session';
const windowMs = 15 * 60 * 1000;
const maxFailures = 5;
const maxBodyBytes = 8192;
const credentialsError = ['invalid_credentials', 'Usuário ou senha inválidos.'];
const sessionError = ['unauthorized', 'A sessão administrativa não está ativa.'];
const bodyError = ['invalid_input', 'Informe um usuário e uma senha válidos.'];

export function apiJson(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

function apiError(response, status, [code, message]) {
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
  return sent === `http://127.0.0.1:${port}` || sent === `http://localhost:${port}`;
}

async function readCredentials(request) {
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
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    return validCredentials(data) ? data : null;
  } catch {
    return null;
  }
}

export function createAdminSessionHandler({ store, origin, secure, now }) {
  const attempts = new Map();
  let sweepAt = 0;

  function blocked(response, address, time) {
    if (time >= sweepAt) {
      for (const [key, { lastFailure, blockedUntil }] of attempts) {
        if (time >= Math.max(lastFailure + windowMs, blockedUntil)) attempts.delete(key);
      }
      sweepAt = time + windowMs;
    }

    const remaining = (attempts.get(address)?.blockedUntil ?? 0) - time;
    if (remaining <= 0) return false;

    response.setHeader('Retry-After', Math.ceil(remaining / 1000));
    apiError(response, 429, ['too_many_attempts', 'Muitas tentativas de acesso. Tente novamente mais tarde.']);
    return true;
  }

  async function signIn(request, response) {
    const address = request.socket.remoteAddress;
    if (blocked(response, address, now())) return;
    const credentials = await readCredentials(request);
    if (!credentials) return apiError(response, 400, bodyError);
    if (blocked(response, address, now())) return;

    const salt = await store.verifyCredentials(credentials);
    const time = now();
    if (blocked(response, address, time)) return;
    const token = salt && store.createSession(salt, time);
    if (!token) {
      const failures = (attempts.get(address)?.failures ?? []).filter((at) => at > time - windowMs);
      failures.push(time);
      attempts.set(address, { failures, lastFailure: time, blockedUntil: failures.length >= maxFailures ? time + windowMs : 0 });
      return apiError(response, 401, credentialsError);
    }

    response.writeHead(204, { 'Set-Cookie': sessionCookie(token, sessionSeconds, secure) }).end();
  }

  return async function handleAdminSession(request, response, path) {
    response.setHeader('Cache-Control', 'no-store');
    if (path !== endpoint) return apiError(response, 404, ['not_found', 'Recurso não encontrado.']);
    if (!allowedOrigin(request, origin)) return apiError(response, 401, ['invalid_origin', 'Origem da solicitação inválida.']);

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
