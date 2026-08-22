/**
 * A ponte entre o site do Concord e o que só o app nativo alcança.
 *
 * Exposta como `window.concordNative`. A página testa a existência dela: se
 * houver, usa o seletor de apps nativo; se não houver, segue com o seletor do
 * navegador. É o mesmo código rodando nos dois lugares, sem ramo duplicado.
 *
 * A superfície é deliberadamente mínima — três funções, nenhuma delas capaz de
 * ler arquivo, abrir processo ou executar comando. Mesmo que o site fosse
 * comprometido, o que se ganha aqui é a lista de janelas.
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('concordNative', {
  version: '1.0.0',
  platform: process.platform,

  /** Janelas e telas abertas, com miniatura e ícone para montar o seletor. */
  listSources: (options) => ipcRenderer.invoke('concord:sources', options ?? {}),

  /**
   * Fixa a fonte que a próxima captura vai usar.
   *
   * Chamar isto e em seguida `getDisplayMedia` faz o Electron devolver
   * exatamente esta fonte, sem abrir seletor nenhum.
   */
  selectSource: (sourceId) => ipcRenderer.invoke('concord:select-source', sourceId),
});
