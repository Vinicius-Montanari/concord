/**
 * Diagnóstico do Concord Desktop.
 *
 * Sobe o Electron sem abrir janela, exercita a captura nativa e imprime o que
 * encontrou. Existe porque a parte nativa é a única que não dá para conferir
 * pelo navegador — e porque quando alguém disser "não lista meu jogo", o
 * primeiro pedido vai ser a saída disto.
 *
 *   npm run diagnose
 */

const { app, desktopCapturer } = require('electron');
const { createAudioCapture } = require('./audio.js');

app.whenReady().then(async () => {
  const relatorio = {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    plataforma: `${process.platform} ${process.arch}`,
  };

  try {
    const fontes = await desktopCapturer.getSources({
      types: ['window', 'screen'],
      thumbnailSize: { width: 160, height: 90 },
      fetchWindowIcons: true,
    });

    const telas = fontes.filter((f) => f.id.startsWith('screen:'));
    const janelas = fontes.filter((f) => !f.id.startsWith('screen:'));

    relatorio.telas = telas.length;
    relatorio.janelas = janelas.length;
    relatorio.comMiniatura = fontes.filter((f) => !f.thumbnail.isEmpty()).length;
    relatorio.comIcone = fontes.filter((f) => f.appIcon && !f.appIcon.isEmpty()).length;

    relatorio.amostra = fontes.slice(0, 12).map((f) => ({
      tipo: f.id.startsWith('screen:') ? 'tela' : 'janela',
      nome: f.name,
      id: f.id,
      miniatura: !f.thumbnail.isEmpty(),
      icone: Boolean(f.appIcon && !f.appIcon.isEmpty()),
    }));

    relatorio.resultado = fontes.length > 0 ? 'ok' : 'nenhuma fonte encontrada';
  } catch (erro) {
    relatorio.resultado = 'falhou';
    relatorio.erro = erro.message;
  }

  // Com --audio <handle>, testa também a captura de áudio daquele processo:
  // liga por três segundos e conta o que chegou. É a parte que mais falha em
  // máquina alheia, e a que menos dá para adivinhar de longe.
  const alvo = process.argv.indexOf('--audio');
  if (alvo !== -1 && process.argv[alvo + 1]) {
    const handle = process.argv[alvo + 1];
    let bytes = 0;
    let pico = 0;

    const captura = createAudioCapture({
      onChunk: (chunk) => {
        bytes += chunk.length;
        for (let i = 0; i + 4 <= chunk.length; i += 4) {
          const v = Math.abs(chunk.readFloatLE(i));
          if (v > pico) pico = v;
        }
      },
    });

    const inicio = await captura.start(`window:${handle}:0`);
    if (!inicio.ok) {
      relatorio.audio = { resultado: 'falhou', motivo: inicio.motivo };
    } else {
      await new Promise((r) => setTimeout(r, 3000));
      captura.stop();

      const segundos = bytes / (48000 * 2 * 4);
      relatorio.audio = {
        resultado: 'ok',
        bytes,
        segundosDeAudio: Number(segundos.toFixed(2)),
        pico: Number(pico.toFixed(4)),
        observacao: pico === 0 ? 'capturou, mas o programa estava em silêncio' : 'som capturado',
      };
    }
  }

  console.log(JSON.stringify(relatorio, null, 2));
  app.exit(relatorio.resultado === 'ok' ? 0 : 1);
});
