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
const productForm = document.querySelector('#product-form');
const saveProduct = productForm.querySelector('button[type="submit"]');
const productStatus = document.querySelector('#product-status');
const productError = document.querySelector('#product-error');
const productFields = {
  invalid_name: productForm.elements.namedItem('name'),
  invalid_description: productForm.elements.namedItem('description'),
  invalid_price: productForm.elements.namedItem('price'),
  invalid_image_url: productForm.elements.namedItem('imageUrl'),
  invalid_image_alt: productForm.elements.namedItem('imageAlt'),
  invalid_features: productForm.elements.namedItem('features'),
};
let busy = false;

function showSession(authenticated) {
  form.hidden = authenticated;
  panel.hidden = !authenticated;
}

async function withFeedback(message, button, operation, status = statusMessage, error = errorMessage) {
  if (busy) return;
  busy = true;
  status.textContent = message;
  error.textContent = '';
  button?.setAttribute('aria-disabled', 'true');
  let result;
  try {
    result = await operation();
  } catch {
    error.textContent = connectionError;
  } finally {
    status.textContent = result ?? '';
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
    productForm.reset();
    productStatus.textContent = '';
    productError.textContent = '';
    for (const field of Object.values(productFields)) field.removeAttribute('aria-invalid');
    showSession(false);
    username.focus();
  });
});

function toPriceCents(value) {
  const price = value.trim();
  if (!price) return null;
  if (!/^\d+(?:[,.]\d{1,2})?$/.test(price)) return NaN;
  const [reais, centavos = ''] = price.split(/[,.]/);
  return Number(reais + centavos.padEnd(2, '0'));
}

function showProductError(code, message) {
  if (Object.hasOwn(productFields, code)) productFields[code].setAttribute('aria-invalid', 'true');
  productError.textContent = message;
}

productForm.addEventListener('input', (event) => event.target.removeAttribute('aria-invalid'));
productForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void withFeedback('Salvando produto…', saveProduct, async () => {
    const fields = Object.values(productFields);
    for (const field of fields) field.removeAttribute('aria-invalid');
    const { name, description, price, imageUrl, imageAlt, features } = Object.fromEntries(new FormData(productForm));
    const priceCents = toPriceCents(price);
    if (priceCents !== null && !Number.isSafeInteger(priceCents)) {
      showProductError('invalid_price', 'Informe um preço não negativo em reais, com até duas casas decimais.');
      return;
    }

    for (const field of fields) field.readOnly = true;
    try {
      const response = await fetch('/api/admin/products', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, description, priceCents, imageUrl, imageAlt, features }),
      });
      if (response.status === 201) {
        productForm.reset();
        return 'Produto cadastrado com sucesso.';
      }
      if (response.status === 401 || response.status === 403) {
        showSession(false);
        errorMessage.textContent = 'Entre novamente para salvar o produto. Os dados digitados foram mantidos.';
        username.focus();
        return;
      }

      const { error } = await response.json();
      showProductError(error.code, error.message);
    } finally {
      for (const field of fields) field.readOnly = false;
    }
  }, productStatus, productError);
});

window.addEventListener('pageshow', (event) => {
  if (event.persisted) void checkSession();
});

void checkSession();
