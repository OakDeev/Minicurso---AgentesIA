const listaProdutos = document.querySelector('#lista-produtos');

for (const produto of produtosExemplo) {
  const item = document.createElement('li');
  item.className = 'product-card';
  const imagem = document.createElement('img');
  imagem.src = produto.imagem;
  imagem.alt = produto.alternativa;
  imagem.width = 600;
  imagem.height = 450;
  const texto = document.createElement('div');
  texto.className = 'product-content';
  const nome = document.createElement('h3');
  nome.textContent = produto.nome;
  const descricao = document.createElement('p');
  descricao.textContent = produto.descricao;
  texto.append(nome, descricao);
  item.append(imagem, texto);
  listaProdutos.append(item);
}
