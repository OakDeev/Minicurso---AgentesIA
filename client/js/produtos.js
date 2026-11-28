const listaProdutos = document.querySelector('#lista-produtos');
const tituloProdutos = document.querySelector('#products-title');
const statusProdutos = document.querySelector('#status-produtos');
const tentarNovamente = document.querySelector('#recarregar-produtos');
const formatoReal = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const janelaDetalhe = document.querySelector('#detalhe-produto');
const statusDetalhe = document.querySelector('#status-detalhe');
const fecharDetalhe = document.querySelector('#fechar-detalhe');
const recarregarDetalhe = document.querySelector('#recarregar-detalhe');
const conteudoDetalhe = document.querySelector('#conteudo-detalhe');
const nomeDetalhe = document.querySelector('#nome-detalhe');
const descricaoDetalhe = document.querySelector('#descricao-detalhe');
const imagemDetalhe = document.querySelector('#imagem-detalhe');
const precoDetalhe = document.querySelector('#preco-detalhe');
const secaoCaracteristicas = document.querySelector('#secao-caracteristicas');
const caracteristicasDetalhe = document.querySelector('#caracteristicas-detalhe');
let detalheAtual;

function produtoLegivel(produto) {
  return typeof produto?.name === 'string' && typeof produto.description === 'string'
    && (produto.priceCents == null || (Number.isSafeInteger(produto.priceCents) && produto.priceCents >= 0))
    && (produto.imageUrl == null || (typeof produto.imageUrl === 'string' && typeof produto.imageAlt === 'string'));
}

function formatarPreco(priceCents) {
  const centavos = priceCents % 100;
  const reais = (priceCents - centavos) / 100;
  return formatoReal.format(`${reais}.${String(centavos).padStart(2, '0')}`);
}

function mostrarDetalhes(produto) {
  nomeDetalhe.textContent = produto.name;
  descricaoDetalhe.textContent = produto.description;
  precoDetalhe.hidden = produto.priceCents == null;
  precoDetalhe.textContent = precoDetalhe.hidden ? '' : formatarPreco(produto.priceCents);
  imagemDetalhe.hidden = !produto.imageUrl;
  imagemDetalhe.alt = produto.imageAlt ?? '';
  if (imagemDetalhe.hidden) imagemDetalhe.removeAttribute('src');
  else imagemDetalhe.src = produto.imageUrl;
  secaoCaracteristicas.hidden = produto.features == null;
  caracteristicasDetalhe.textContent = produto.features ?? '';
  statusDetalhe.textContent = '';
  conteudoDetalhe.hidden = false;
  conteudoDetalhe.scrollTop = 0;
}

async function carregarDetalhes() {
  const { id, consulta } = detalheAtual;
  const { signal } = consulta;
  if (document.activeElement === recarregarDetalhe) fecharDetalhe.focus();
  recarregarDetalhe.hidden = true;
  conteudoDetalhe.hidden = true;
  statusDetalhe.textContent = 'Carregando detalhes…';

  try {
    const resposta = await fetch(`/api/products/${encodeURIComponent(id)}`, { signal });
    if (signal.aborted) return;
    if (resposta.status === 404) {
      statusDetalhe.textContent = 'Este produto não está disponível.';
      return;
    }
    if (!resposta.ok) throw new Error('Resposta HTTP inválida.');
    const produto = await resposta.json();
    if (signal.aborted) return;
    if (!produtoLegivel(produto) || produto.id !== id
      || (produto.features != null && typeof produto.features !== 'string')) {
      throw new Error('Detalhes inválidos.');
    }
    mostrarDetalhes(produto);
  } catch {
    if (signal.aborted) return;
    statusDetalhe.textContent = 'Não foi possível carregar os detalhes.';
    recarregarDetalhe.hidden = false;
  }
}

function abrirJanelaDetalhe(id, acionador) {
  detalheAtual = { id, acionador, consulta: new AbortController() };
  janelaDetalhe.showModal();
  void carregarDetalhes();
}

function fecharJanelaDetalhe() {
  const { acionador, consulta } = detalheAtual;
  consulta.abort();
  detalheAtual = undefined;
  janelaDetalhe.close();
  acionador.focus();
}

fecharDetalhe.addEventListener('click', fecharJanelaDetalhe);
recarregarDetalhe.addEventListener('click', carregarDetalhes);
janelaDetalhe.addEventListener('cancel', (evento) => {
  evento.preventDefault();
  fecharJanelaDetalhe();
});
janelaDetalhe.addEventListener('keydown', (evento) => {
  if (evento.key !== 'Tab' || evento.altKey || evento.ctrlKey || evento.metaKey) return;
  const ultimo = [conteudoDetalhe, recarregarDetalhe, fecharDetalhe].find((controle) => !controle.hidden);
  const limite = evento.shiftKey ? fecharDetalhe : ultimo;
  if (document.activeElement !== limite) return;
  evento.preventDefault();
  (evento.shiftKey ? ultimo : fecharDetalhe).focus();
});

function criarCartao(produto) {
  const item = document.createElement('li');
  item.className = 'product-card';
  if (produto.imageUrl) {
    const imagem = document.createElement('img');
    imagem.src = produto.imageUrl;
    imagem.alt = produto.imageAlt;
    imagem.width = 600;
    imagem.height = 450;
    item.append(imagem);
  }

  const texto = document.createElement('div');
  texto.className = 'product-content';
  const nome = document.createElement('h3');
  nome.textContent = produto.name;
  const descricao = document.createElement('p');
  descricao.textContent = produto.description;
  const origem = document.createElement('p');
  origem.className = 'product-origin';
  origem.textContent = 'Produto próprio';
  texto.append(nome, descricao, origem);

  if (produto.priceCents != null) {
    const preco = document.createElement('p');
    preco.className = 'product-price';
    preco.textContent = formatarPreco(produto.priceCents);
    texto.append(preco);
  }

  if (typeof produto.id === 'string' && produto.id) {
    const detalhes = document.createElement('button');
    detalhes.type = 'button';
    detalhes.className = 'product-detail-button';
    detalhes.textContent = 'Ver detalhes';
    detalhes.setAttribute('aria-haspopup', 'dialog');
    detalhes.addEventListener('click', () => abrirJanelaDetalhe(produto.id, detalhes));
    texto.append(detalhes);
  }

  item.append(texto);
  return item;
}

async function carregarProdutos() {
  listaProdutos.replaceChildren();
  statusProdutos.textContent = 'Carregando produtos…';
  tentarNovamente.hidden = true;

  try {
    const resposta = await fetch('/api/products');
    if (!resposta.ok) throw new Error('Resposta HTTP inválida.');
    const produtos = await resposta.json();
    if (!Array.isArray(produtos) || !produtos.every(produtoLegivel)) {
      throw new Error('Catálogo inválido.');
    }
    const cartoes = document.createDocumentFragment();
    for (const produto of produtos) cartoes.append(criarCartao(produto));
    listaProdutos.append(cartoes);
    statusProdutos.textContent = produtos.length ? '' : 'Nenhum produto disponível no momento.';
  } catch {
    statusProdutos.textContent = 'Não foi possível carregar os produtos.';
    tentarNovamente.hidden = false;
  }
}

tentarNovamente.addEventListener('click', () => {
  tituloProdutos.focus();
  void carregarProdutos();
});
void carregarProdutos();
