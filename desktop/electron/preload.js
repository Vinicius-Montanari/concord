/**
 * A ponte entre o site do Concord e o que só o app nativo alcança.
 *
 * Exposta como `window.concordNative`. A página testa a existência dela: se
 * houver, usa o seletor de apps e o áudio por processo; se não houver, segue
 * com o seletor do navegador. É o mesmo código rodando nos dois lugares, sem
 * ramo duplicado.
 *
 * A superfície é deliberadamente mínima e nenhuma função aqui é capaz de ler
 * arquivo, abrir processo arbitrário ou executar comando.
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('concordNative', {
  version: '1.0.0',
  platform: process.platform,

  /** Janelas e telas abertas, com miniatura e ícone para montar o seletor. */
  listSources: (options) => ipcRenderer.invoke('concord:sources', options ?? {}),

  /**
   * Fixa a fonte da próxima captura e tenta ligar o áudio daquele processo.
   *
   * Devolve `{ ok, audio, motivo }`, onde `audio` é 'processo' quando o som sai
   * isolado do app escolhido, ou 'sistema' quando foi preciso cair para a
   * mistura do computador inteiro.
   */
  selectSource: (sourceId) => ipcRenderer.invoke('concord:select-source', sourceId),

  /** Desliga o capturador ao fim da transmissão. */
  stopAudio: () => ipcRenderer.invoke('concord:stop-audio'),

  /** PCM cru do processo capturado: 48 kHz, 2 canais, float 32, intercalado. */
  onAudioChunk: (handler) => {
    const listener = (event, chunk) => handler(chunk);
    ipcRenderer.on('concord:audio-chunk', listener);
    return () => ipcRenderer.off('concord:audio-chunk', listener);
  },
});
