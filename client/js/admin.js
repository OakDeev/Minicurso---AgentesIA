const endpoint = '/api/admin/session';
const productsEndpoint = '/api/admin/products';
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
const productTitle = document.querySelector('#product-title');
const saveProduct = productForm.querySelector('button[type="submit"]');
const cancelProduct = document.querySelector('#cancel-product');
const productStatus = document.querySelector('#product-status');
const productError = document.querySelector('#product-error');
const productList = document.querySelector('#product-list');
const listTitle = document.querySelector('#product-list-title');
const listStatus = document.querySelector('#product-list-status');
const listError = document.querySelector('#product-list-error');
const productItems = document.querySelector('#product-items');
const emptyProducts = document.querySelector('#empty-products');
const newProduct = document.querySelector('#new-product');
const retryProducts = document.querySelector('#retry-products');
const deactivateDialog = document.querySelector('#deactivate-dialog');
const deactivateDescription = document.querySelector('#deactivate-description');
const cancelDeactivation = document.querySelector('#cancel-deactivation');
const confirmDeactivation = document.querySelector('#confirm-deactivation');
const deactivateStatus = document.querySelector('#deactivate-status');
const deactivateError = document.querySelector('#deactivate-error');
const productFields = {
  invalid_name: productForm.elements.namedItem('name'),
  invalid_description: productForm.elements.namedItem('description'),
  invalid_price: productForm.elements.namedItem('price'),
  invalid_image_url: productForm.elements.namedItem('imageUrl'),
  invalid_image_alt: productForm.elements.namedItem('imageAlt'),
  invalid_features: productForm.elements.namedItem('features'),
};
let busy = false;
let editing = null;
let listedProducts = [];
let pendingDeactivation = null;

function showSession(authenticated) {
  if (!authenticated && deactivateDialog.open) deactivateDialog.close();
  form.hidden = authenticated;
  panel.hidden = !authenticated;
}

function requireSession(message) {
  showSession(false);
  errorMessage.textContent = message;
  username.focus();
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

function renderProducts(products) {
  listedProducts = products;
  const items = products.map((product) => {
    const item = document.createElement('li');
    item.className = 'product-item';
    const summary = document.createElement('div');
    summary.className = 'product-summary';
    const name = document.createElement('h3');
    name.textContent = product.name;
    const status = document.createElement('p');
    status.className = 'product-state';
    status.textContent = product.status === 'ativo' ? 'Ativo' : 'Inativo';
    summary.append(name, status);

    const actions = document.createElement('div');
    actions.className = 'product-actions';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'secondary-button';
    edit.textContent = 'Editar';
    edit.setAttribute('aria-label', `Editar ${product.name}`);
    edit.addEventListener('click', () => openProductForm(product));
    const active = product.status === 'ativo';
    const availability = document.createElement('button');
    availability.type = 'button';
    availability.id = `availability-${product.id}`;
    availability.className = 'secondary-button';
    availability.textContent = active ? 'Desativar' : 'Reativar';
    availability.setAttribute('aria-label', `${availability.textContent} ${product.name}`);
    availability.addEventListener('click', () => {
      if (busy) return;
      if (active) {
        pendingDeactivation = product;
        deactivateDescription.textContent = `“${product.name}” deixará de aparecer na lista pública.`;
        deactivateStatus.textContent = '';
        deactivateError.textContent = '';
        deactivateDialog.showModal();
      } else {
        void updateAvailability(product, 'ativo', availability);
      }
    });
    actions.append(edit, availability);
    item.append(summary, actions);
    return item;
  });
  productItems.replaceChildren(...items);
  emptyProducts.hidden = products.length !== 0;
}

async function updateAvailability(product, status, button) {
  const deactivating = status === 'inativo';
  const feedback = deactivating ? deactivateStatus : listStatus;
  const errorFeedback = deactivating ? deactivateError : listError;
  const loading = deactivating ? 'Desativando produto…' : 'Reativando produto…';
  await withFeedback(loading, button, async () => {
    const response = await fetch(`${productsEndpoint}/${encodeURIComponent(product.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    if (response.status === 401) {
      requireSession('Entre novamente para alterar a disponibilidade.');
      return;
    }
    if (!response.ok) {
      const { error } = await response.json();
      errorFeedback.textContent = error.message;
      return;
    }

    const updated = await response.json();
    const message = deactivating ? 'Produto desativado.' : 'Produto reativado.';
    if (deactivating) deactivateDialog.close();
    renderProducts(listedProducts.map((item) => item.id === updated.id ? updated : item));
    document.getElementById(`availability-${updated.id}`).focus();
    if (deactivating) listStatus.textContent = message;
    return message;
  }, feedback, errorFeedback);
}

cancelDeactivation.addEventListener('click', () => {
  if (!busy) deactivateDialog.close();
});
deactivateDialog.addEventListener('cancel', (event) => {
  if (busy) event.preventDefault();
});
confirmDeactivation.addEventListener('click', () => {
  if (deactivateDialog.open) void updateAvailability(pendingDeactivation, 'inativo', confirmDeactivation);
});

async function loadProducts(button = null) {
  await withFeedback('Carregando produtos…', button, async () => {
    try {
      const response = await fetch(productsEndpoint);
      if (response.status === 401) {
        requireSession('Entre novamente para consultar os produtos.');
        return;
      }
      if (!response.ok) throw new Error();
      renderProducts(await response.json());
      if (document.activeElement === retryProducts) listTitle.focus();
      retryProducts.hidden = true;
    } catch {
      listError.textContent = 'Não foi possível carregar os produtos. Tente novamente.';
      retryProducts.hidden = false;
    }
  }, listStatus, listError);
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
  if (!panel.hidden && !productList.hidden) await loadProducts();
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  await withFeedback('Entrando…', loginButton, async () => {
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
  if (!panel.hidden && !productList.hidden) await loadProducts();
});

logout.addEventListener('click', () => {
  void withFeedback('Encerrando sessão…', logout, async () => {
    const response = await fetch(endpoint, { method: 'DELETE' });
    if (response.status !== 204 && response.status !== 401) throw new Error();
    resetProductForm();
    productForm.hidden = true;
    productList.hidden = false;
    renderProducts([]);
    emptyProducts.hidden = true;
    listError.textContent = '';
    retryProducts.hidden = true;
    showSession(false);
    username.focus();
  });
});

function resetProductForm() {
  editing = null;
  productForm.reset();
  productStatus.textContent = '';
  productError.textContent = '';
  for (const field of Object.values(productFields)) field.removeAttribute('aria-invalid');
}

function fillProductForm(product) {
  const { name, description, priceCents, imageUrl, imageAlt, features } = product;
  const digits = String(priceCents ?? '').padStart(3, '0');
  productFields.invalid_name.value = name;
  productFields.invalid_description.value = description;
  productFields.invalid_price.value = priceCents === null ? '' : `${digits.slice(0, -2)},${digits.slice(-2)}`;
  productFields.invalid_image_url.value = imageUrl ?? '';
  productFields.invalid_image_alt.value = imageAlt ?? '';
  productFields.invalid_features.value = features ?? '';
  editing = { id: product.id, fields: productFormValues() };
}

function openProductForm(product = null) {
  if (busy) return;
  resetProductForm();
  if (product) fillProductForm(product);
  productTitle.textContent = product ? 'Editar produto próprio' : 'Cadastrar produto próprio';
  productList.hidden = true;
  productForm.hidden = false;
  productTitle.focus();
}

function showProductList() {
  resetProductForm();
  productForm.hidden = true;
  productList.hidden = false;
  listTitle.focus();
}

newProduct.addEventListener('click', () => openProductForm());
retryProducts.addEventListener('click', () => { void loadProducts(retryProducts); });
cancelProduct.addEventListener('click', () => {
  if (busy) return;
  showProductList();
  void loadProducts();
});

function toPriceCents(value) {
  const price = value.trim();
  if (!price) return null;
  if (!/^\d+(?:[,.]\d{1,2})?$/.test(price)) return NaN;
  const [reais, centavos = ''] = price.split(/[,.]/);
  return Number(reais + centavos.padEnd(2, '0'));
}

function productFormValues() {
  const { name, description, price, imageUrl, imageAlt, features } = Object.fromEntries(new FormData(productForm));
  return {
    name, description, priceCents: toPriceCents(price),
    imageUrl: imageUrl || null, imageAlt: imageAlt || null, features: features || null,
  };
}

function showProductError(code, message) {
  if (Object.hasOwn(productFields, code)) productFields[code].setAttribute('aria-invalid', 'true');
  productError.textContent = message;
}

productForm.addEventListener('input', (event) => event.target.removeAttribute('aria-invalid'));
productForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  let confirmation;
  await withFeedback('Salvando produto…', saveProduct, async () => {
    const fields = Object.values(productFields);
    for (const field of fields) field.removeAttribute('aria-invalid');
    const data = productFormValues();
    if (data.priceCents !== null && !Number.isSafeInteger(data.priceCents)) {
      showProductError('invalid_price', 'Informe um preço não negativo em reais, com até duas casas decimais.');
      return;
    }

    const changes = editing
      ? Object.fromEntries(Object.entries(data).filter(([key, value]) => value !== editing.fields[key]))
      : data;
    if (!Object.keys(changes).length) return 'Nenhuma alteração para salvar.';

    for (const field of fields) field.readOnly = true;
    try {
      const url = editing ? `${productsEndpoint}/${encodeURIComponent(editing.id)}` : productsEndpoint;
      const response = await fetch(url, {
        method: editing ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(changes),
      });
      if (response.status === 201 || response.status === 200) {
        const saved = await response.json();
        const created = response.status === 201;
        renderProducts(created
          ? [saved, ...listedProducts]
          : listedProducts.map((item) => item.id === saved.id ? saved : item));
        showProductList();
        confirmation = created ? 'Produto cadastrado com sucesso.' : 'Produto atualizado com sucesso.';
        return;
      }
      if (response.status === 401) {
        requireSession('Entre novamente para salvar o produto. Os dados digitados foram mantidos.');
        return;
      }

      const { error } = await response.json();
      showProductError(error.code, error.message);
    } finally {
      for (const field of fields) field.readOnly = false;
    }
  }, productStatus, productError);
  if (!confirmation) return;
  if (!retryProducts.hidden) await loadProducts();
  if (!panel.hidden) listStatus.textContent = confirmation;
});

window.addEventListener('pageshow', (event) => {
  if (event.persisted) void checkSession();
});

void checkSession();
