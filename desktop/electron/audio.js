/**
 * Ponte com o capturador de áudio por processo.
 *
 * O trabalho pesado é de um programa em Rust (`native/concord-audio`), que roda
 * separado e escreve PCM cru na saída padrão. Aqui só se cuida de ligá-lo à
 * janela certa, repassar os bytes para a página e desligá-lo no fim.
 *
 * Programa separado, e não módulo acoplado, porque assim dá para testá-lo
 * sozinho quando algo não funciona:
 *
 *     concord-audio.exe --hwnd 847972946 > som.raw
 */

const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const START_TIMEOUT_MS = 3000;

/** No pacote instalado o binário vai em recursos; em desenvolvimento, no alvo do cargo. */
function binaryPath() {
  const packaged = path.join(process.resourcesPath ?? '', 'concord-audio.exe');
  if (fs.existsSync(packaged)) return packaged;

  return path.join(
    __dirname,
    '..',
    'native',
    'concord-audio',
    'target',
    'release',
    'concord-audio.exe'
  );
}

/** O Electron identifica janelas como `window:<handle>:<n>`. */
function handleFromSourceId(sourceId) {
  const parts = String(sourceId).split(':');
  if (parts[0] !== 'window') return null;

  const handle = Number(parts[1]);
  return Number.isFinite(handle) && handle > 0 ? handle : null;
}

function createAudioCapture({ onChunk }) {
  let child = null;

  function stop() {
    if (!child) return;

    const encerrando = child;
    child = null;
    encerrando.kill();
  }

  /**
   * Liga a captura e só resolve depois que o programa confirma que capturou —
   * assim quem chama sabe, antes de pedir o vídeo, se pode contar com o áudio
   * por processo ou se precisa cair para o som do sistema.
   */
  function start(sourceId) {
    stop();

    const handle = handleFromSourceId(sourceId);
    if (handle === null) {
      return Promise.resolve({ ok: false, motivo: 'tela inteira não tem processo dono' });
    }

    const binary = binaryPath();
    if (!fs.existsSync(binary)) {
      return Promise.resolve({ ok: false, motivo: 'capturador de áudio não foi compilado' });
    }

    return new Promise((resolve) => {
      let resolved = false;
      const settle = (resultado) => {
        if (resolved) return;
        resolved = true;
        resolve(resultado);
      };

      const processo = spawn(binary, ['--hwnd', String(handle)], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      child = processo;

      /**
       * O cano entrega blocos de tamanho arbitrário, sem respeitar a fronteira
       * das amostras. Repassar assim corromperia o áudio: quem lê do outro lado
       * interpretaria bytes de duas amostras vizinhas como uma só. Pior, um
       * bloco de tamanho não múltiplo de 4 faz `new Float32Array` lançar.
       *
       * Então o resto viaja para o bloco seguinte, e só saem daqui quadros
       * estéreo inteiros — 8 bytes, dois floats.
       */
      const FRAME_BYTES = 8;
      let resto = Buffer.alloc(0);

      processo.stdout.on('data', (chunk) => {
        if (child !== processo) return;

        const dados = resto.length > 0 ? Buffer.concat([resto, chunk]) : chunk;
        const inteiros = dados.length - (dados.length % FRAME_BYTES);

        if (inteiros > 0) onChunk(dados.subarray(0, inteiros));

        resto =
          inteiros < dados.length ? Buffer.from(dados.subarray(inteiros)) : Buffer.alloc(0);
      });

      // O capturador fala em JSON por linha na saída de erro.
      let pendente = '';
      processo.stderr.on('data', (data) => {
        pendente += data.toString();
        const linhas = pendente.split('\n');
        pendente = linhas.pop() ?? '';

        for (const linha of linhas) {
          if (!linha.trim()) continue;

          try {
            const evento = JSON.parse(linha);
            if (evento.evento === 'capturando') settle({ ok: true });
            else if (evento.evento === 'erro') settle({ ok: false, motivo: evento.detalhe });
          } catch {
            /* Linha que não é JSON não interessa. */
          }
        }
      });

      processo.on('error', (erro) => settle({ ok: false, motivo: erro.message }));
      processo.on('exit', (code) => {
        if (child === processo) child = null;
        settle({ ok: false, motivo: `capturador saiu com código ${code}` });
      });

      // Sem confirmação em tempo hábil, seguir sem áudio por processo é melhor
      // que travar a transmissão esperando.
      setTimeout(() => settle({ ok: false, motivo: 'o capturador não respondeu' }), START_TIMEOUT_MS);
    });
  }

  return { start, stop, get running() { return child !== null; } };
}

module.exports = { createAudioCapture, handleFromSourceId };
