const listaProdutos = document.querySelector('#lista-produtos');
const tituloProdutos = document.querySelector('#products-title');
const statusProdutos = document.querySelector('#status-produtos');
const tentarNovamente = document.querySelector('#recarregar-produtos');
const formatoReal = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

function produtoLegivel(produto) {
  return typeof produto?.name === 'string' && typeof produto.description === 'string'
    && (produto.priceCents == null || (Number.isSafeInteger(produto.priceCents) && produto.priceCents >= 0))
    && (produto.imageUrl == null || (typeof produto.imageUrl === 'string' && typeof produto.imageAlt === 'string'));
}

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
    const centavos = produto.priceCents % 100;
    const reais = (produto.priceCents - centavos) / 100;
    preco.textContent = formatoReal.format(`${reais}.${String(centavos).padStart(2, '0')}`);
    texto.append(preco);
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
