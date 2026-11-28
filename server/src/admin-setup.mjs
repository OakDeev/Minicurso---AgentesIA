import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { openAdminStore, validCredentials } from './admin-store.mjs';

export async function runAdminSetup({ databasePath, input = stdin, output = stdout } = {}) {
  if (!input.isTTY || !output.isTTY) throw new Error('Execute o comando em um terminal interativo.');

  let muted = false;
  const terminal = new Writable({
    write(chunk, encoding, done) {
      if (muted) done();
      else output.write(chunk, encoding, done);
    },
  });
  terminal.columns = output.columns;
  const prompt = createInterface({ input, output: terminal, terminal: true, historySize: 0 });
  const cancel = new AbortController();
  prompt.on('SIGINT', () => prompt.close());
  prompt.once('close', () => cancel.abort());
  const options = { signal: cancel.signal };
  let credentials;
  try {
    const username = await prompt.question('Usuário administrativo: ', options);
    output.write('Senha administrativa (oculta): ');
    muted = true;
    const password = await prompt.question('', options);
    credentials = { username, password };
  } finally {
    prompt.close();
    if (muted) output.write('\n');
  }

  if (!validCredentials(credentials)) throw new Error('Informe um usuário e uma senha válidos.');
  const store = openAdminStore(databasePath);
  try {
    await store.setAccount(credentials);
  } finally {
    store.close();
  }
  output.write('Credencial salva. Sessões anteriores foram encerradas.\n');
}

if (import.meta.main) {
  try {
    await runAdminSetup({ databasePath: process.env.LOJA_DB_PATH });
  } catch (error) {
    const message = error.name === 'AbortError' ? 'Operação cancelada.' : 'Não foi possível salvar a credencial.';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
