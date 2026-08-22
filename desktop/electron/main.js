/**
 * Processo principal do Concord Desktop.
 *
 * O app é uma casca: ele abre o próprio site do Concord numa janela nativa e
 * acrescenta as duas coisas que uma página não alcança — listar os programas
 * abertos e capturar o áudio de um deles. Nada do frontend é empacotado aqui,
 * então melhoria no site chega ao app sem republicar o app.
 */

const { app, BrowserWindow, desktopCapturer, ipcMain, shell, session } = require('electron');
const path = require('node:path');
const { createAudioCapture } = require('./audio.js');

const SITE = process.env.CONCORD_URL ?? 'https://concord.framelink.com.br';
const ORIGIN = new URL(SITE).origin;

/**
 * A fonte escolhida na tela de transmissão do Concord, guardada entre o clique
 * e a chamada de captura que vem logo depois.
 *
 * O Electron pede a fonte no momento em que a página chama `getDisplayMedia`,
 * e não antes — então a escolha precisa esperar aqui nesse intervalo.
 */
let pendingSource = null;
let mainWindow = null;

/**
 * Se o áudio da transmissão vem do processo escolhido ou da mistura do sistema.
 *
 * A distinção é o motivo de este app existir: com áudio por processo a voz do
 * Discord não entra na transmissão; com o do sistema, entra.
 */
let audioMode = 'sistema';

const audioCapture = createAudioCapture({
  onChunk: (chunk) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('concord:audio-chunk', chunk);
    }
  },
});

function createWindow() {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 940,
    minHeight: 600,
    backgroundColor: '#060709',
    autoHideMenuBar: true,
    title: 'Concord',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow = window;
  window.loadURL(SITE);

  // Link para fora abre no navegador de verdade, não vira uma janela órfã sem
  // barra de endereço dentro do app.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http')) shell.openExternal(url);
    return { action: 'deny' };
  });

  // Navegar para fora do Concord dentro da janela também não: a ponte nativa
  // fica exposta ao que estiver carregado.
  window.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== ORIGIN) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  return window;
}

function registerCapture() {
  /**
   * Entrega a fonte já escolhida na interface do Concord.
   *
   * É isto que substitui o seletor do navegador: quando a página chama
   * `getDisplayMedia`, o Electron pergunta aqui qual fonte usar, e nós
   * respondemos com a que a pessoa clicou — uma escolha só, sem segunda tela.
   */
  session.defaultSession.setDisplayMediaRequestHandler(
    (request, callback) => {
      if (!pendingSource) {
        callback({});
        return;
      }

      const source = pendingSource;
      pendingSource = null;

      // Com o capturador nativo rodando, o áudio já vem por fora e pedir o do
      // sistema aqui só traria a voz do Discord de volta.
      if (audioMode === 'processo') {
        callback({ video: source });
        return;
      }

      callback({ video: source, audio: 'loopback' });
    },
    { useSystemPicker: false }
  );

  ipcMain.handle('concord:sources', async (event, { thumbnailWidth = 320 } = {}) => {
    const sources = await desktopCapturer.getSources({
      types: ['window', 'screen'],
      thumbnailSize: { width: thumbnailWidth, height: Math.round((thumbnailWidth * 9) / 16) },
      fetchWindowIcons: true,
    });

    // A própria janela do Concord sai da lista: escolhê-la só produz efeito
    // túnel de espelho. Filtrar pelo id de mídia, e não pelo título, porque o
    // título acompanha a página e muda ao entrar numa sala.
    const selfId = mainWindow?.getMediaSourceId?.() ?? null;

    return sources
      .filter((source) => source.id !== selfId)
      .map((source) => ({
        id: source.id,
        name: source.name,
        kind: source.id.startsWith('screen:') ? 'screen' : 'window',
        thumbnail: source.thumbnail.isEmpty() ? null : source.thumbnail.toDataURL(),
        icon: source.appIcon && !source.appIcon.isEmpty() ? source.appIcon.toDataURL() : null,
      }));
  });

  ipcMain.handle('concord:select-source', async (event, sourceId) => {
    const sources = await desktopCapturer.getSources({
      types: ['window', 'screen'],
      thumbnailSize: { width: 0, height: 0 },
    });

    const source = sources.find((candidate) => candidate.id === sourceId);
    if (!source) return { ok: false, audio: 'nenhum' };

    pendingSource = source;

    // Tentar o áudio por processo antes de a página pedir o vídeo: o resultado
    // decide o que responder no handler de captura, e a interface precisa saber
    // qual dos dois sons ela vai transmitir.
    const audio = await audioCapture.start(sourceId);
    audioMode = audio.ok ? 'processo' : 'sistema';

    return { ok: true, audio: audioMode, motivo: audio.ok ? null : audio.motivo };
  });

  ipcMain.handle('concord:stop-audio', () => {
    audioCapture.stop();
    audioMode = 'sistema';
    return true;
  });
}

app.whenReady().then(() => {
  registerCapture();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => audioCapture.stop());

app.on('window-all-closed', () => {
  audioCapture.stop();
  if (process.platform !== 'darwin') app.quit();
});
