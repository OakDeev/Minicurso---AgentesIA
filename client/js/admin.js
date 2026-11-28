const endpoint = '/api/admin/session';
const form = document.querySelector('#admin-login');
const loginButton = form.querySelector('button');
const username = document.querySelector('#admin-username');
const password = document.querySelector('#admin-password');
const panel = document.querySelector('#admin-panel');
const sessionTitle = document.querySelector('#admin-session-title');
const logout = document.querySelector('#admin-logout');
const statusMessage = document.querySelector('#admin-status');
const errorMessage = document.querySelector('#admin-error');
const connectionError = 'Não foi possível se comunicar com o servidor. Tente novamente.';
let busy = false;

function showSession(authenticated) {
  form.hidden = authenticated;
  panel.hidden = !authenticated;
}

async function withFeedback(message, button, operation) {
  if (busy) return;
  busy = true;
  statusMessage.textContent = message;
  errorMessage.textContent = '';
  button?.setAttribute('aria-disabled', 'true');
  try {
    await operation();
  } catch {
    errorMessage.textContent = connectionError;
  } finally {
    statusMessage.textContent = '';
    button?.removeAttribute('aria-disabled');
    busy = false;
  }
}

async function checkSession() {
  await withFeedback('Verificando sessão…', null, async () => {
    try {
      const response = await fetch(endpoint, { cache: 'no-store' });
      if (response.status !== 200 && response.status !== 401) throw new Error();
      showSession(response.status === 200);
    } catch (error) {
      showSession(false);
      throw error;
    }
  });
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  void withFeedback('Entrando…', loginButton, async () => {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: username.value, password: password.value }),
    });
    switch (response.status) {
      case 204:
        form.reset();
        showSession(true);
        sessionTitle.focus();
        break;
      case 400:
        errorMessage.textContent = 'Informe um usuário e uma senha válidos.';
        break;
      case 401:
        errorMessage.textContent = 'Usuário ou senha inválidos.';
        break;
      case 429:
        errorMessage.textContent = 'Muitas tentativas de acesso. Tente novamente mais tarde.';
        break;
      default:
        throw new Error();
    }
  });
});

logout.addEventListener('click', () => {
  void withFeedback('Encerrando sessão…', logout, async () => {
    const response = await fetch(endpoint, { method: 'DELETE' });
    if (response.status !== 204 && response.status !== 401) throw new Error();
    showSession(false);
    username.focus();
  });
});

window.addEventListener('pageshow', (event) => {
  if (event.persisted) void checkSession();
});

void checkSession();
