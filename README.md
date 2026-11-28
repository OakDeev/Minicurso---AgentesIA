# Loja Exemplo

## Acesso administrativo local

Use Node.js 24.12 ou posterior. O projeto usa os módulos HTTP e SQLite do Node.js e dispensa a instalação de dependências.

1. Execute `node server/src/admin-setup.mjs` em um terminal interativo. Informe o usuário e a senha. O mesmo comando redefine a conta e encerra as sessões anteriores.
2. Execute `node server/src/server.mjs`.
3. Abra `http://127.0.0.1:3000` e selecione **Área administrativa** no cabeçalho.

O banco usa `server/data/loja.sqlite` por padrão. Para usar outro arquivo, defina `LOJA_DB_PATH` com um caminho fora de `client/` e do controle de versão antes de executar os dois comandos. A porta local pode ser alterada com `PORT`.

Em produção, defina `NODE_ENV=production` e `LOJA_ORIGIN` com a origem HTTPS do site, sem caminho ou barra final. O servidor escuta na interface local para receber tráfego de um proxy reverso que termina a conexão HTTPS. Nesse cenário, o limite de login usa o endereço de conexão do proxy. Para limitar por IP do visitante na implantação, configure o limite no proxy confiável.

## Verificação

Execute `node --test tests/pb-06.test.mjs` para validar a API e o comando local. `node --test` também executa os testes da vitrine e requer Chrome, Edge ou Chromium.
