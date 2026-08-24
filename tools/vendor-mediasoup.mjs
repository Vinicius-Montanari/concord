/**
 * Empacota o mediasoup-client para o navegador, uma vez.
 *
 * A biblioteca é CommonJS com nove dependências, então não carrega direto como
 * módulo. O resultado é **versionado** em public/js/vendor, e por isso o deploy
 * continua sem passo de build: o Dockerfile só copia arquivos.
 *
 * Rode à mão quando subir a versão da biblioteca:
 *
 *     node tools/vendor-mediasoup.mjs
 */

import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';

const versao = JSON.parse(
  readFileSync('node_modules/mediasoup-client/package.json', 'utf8')
).version;

const SAIDA = 'public/js/vendor/mediasoup-client.js';

await build({
  stdin: {
    contents: 'export { Device, detectDevice, version } from "mediasoup-client";',
    resolveDir: process.cwd(),
    loader: 'js',
  },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  minify: true,
  outfile: SAIDA,
  // O pacote `debug`, que vem de carona, lê process.env; sem isto o bundle
  // quebraria no navegador.
  define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis' },
  legalComments: 'none',
});

const bundle = readFileSync(SAIDA, 'utf8');
writeFileSync(
  SAIDA,
  `// Gerado por tools/vendor-mediasoup.mjs a partir de mediasoup-client ${versao}.\n` +
    `// Não edite à mão: rode o script de novo.\n${bundle}`
);

console.log(`mediasoup-client ${versao} empacotado em ${SAIDA}`);
