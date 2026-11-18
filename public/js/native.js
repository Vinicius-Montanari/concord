/**
 * Ponte com o app desktop, quando ele existe.
 *
 * O mesmo código roda no site e dentro do Concord Desktop. A diferença é só
 * esta: no app há `window.concordNative`, e com ela dá para listar os programas
 * abertos e escolher um sem passar pelo seletor do navegador.
 *
 * Tudo aqui degrada para "não disponível" em silêncio — o site precisa
 * continuar funcionando sem nada disso.
 */

const bridge = typeof window !== 'undefined' ? window.concordNative ?? null : null;

export function isDesktop() {
  return Boolean(bridge);
}

export function desktopVersion() {
  return bridge?.version ?? null;
}

/** Janelas e telas abertas, prontas para virar cartões no seletor. */
export async function listApps() {
  if (!bridge) return [];

  try {
    const sources = await bridge.listSources({ thumbnailWidth: 320 });
    // Telas primeiro: quem quer transmitir o monitor inteiro costuma querer
    // isso de cara, e a lista de janelas pode ser longa.
    return sources.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'screen' ? -1 : 1));
  } catch (error) {
    console.error('[concord] não foi possível listar os apps', error);
    return [];
  }
}

/**
 * Fixa a fonte da próxima captura.
 *
 * Depois disto, `getDisplayMedia` devolve exatamente esta janela sem abrir
 * seletor nenhum — é o que torna a escolha única.
 */
export async function selectApp(sourceId) {
  if (!bridge) return { ok: false, audio: 'nenhum' };

  try {
    return await bridge.selectSource(sourceId);
  } catch (error) {
    console.error('[concord] não foi possível fixar a fonte', error);
    return { ok: false, audio: 'nenhum' };
  }
}

/**
 * Monta a trilha de áudio do processo capturado.
 *
 * O programa nativo entrega PCM cru; um AudioWorklet o devolve como som, e o
 * `MediaStreamAudioDestinationNode` o transforma numa trilha comum — daí para
 * frente o WebRTC não sabe nem precisa saber de onde ela veio.
 *
 * Devolve `null` quando o app não está capturando por processo, e aí o áudio
 * segue vindo da própria captura de tela.
 */
export async function createAppAudioTrack() {
  if (!bridge?.onAudioChunk) return null;

  const context = new AudioContext({ sampleRate: 48_000 });

  // Contexto nasce suspenso pela política de autoplay, e suspenso o worklet
  // nunca roda — a trilha sairia viva e muda.
  if (context.state === 'suspended') await context.resume();

  await context.audioWorklet.addModule('/js/pcm-player.worklet.js');

  const player = new AudioWorkletNode(context, 'concord-pcm', {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
  });

  const destination = context.createMediaStreamDestination();
  player.connect(destination);

  const unsubscribe = bridge.onAudioChunk((chunk) => {
    // `transfer` evita copiar: o buffer sai daqui e entra no worklet.
    const copy = chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
    player.port.postMessage(copy, [copy]);
  });

  const [track] = destination.stream.getAudioTracks();

  // Fechar o contexto junto com a trilha, senão sobra um AudioContext por
  // transmissão e o navegador acaba recusando novos.
  const originalStop = track.stop.bind(track);
  track.stop = () => {
    unsubscribe?.();
    originalStop();
    context.close().catch(() => {});
  };

  return track;
}

/** O app desktop desta pessoa sabe procurar versão nova? */
export function canCheckUpdates() {
  return typeof bridge?.checkForUpdates === 'function';
}

/**
 * Pede ao app que procure versão nova agora.
 *
 * Devolve `{ status, version, message }`, onde `status` é `'atualizado'`,
 * `'baixando'` (o app avisa quando estiver pronta para instalar),
 * `'pronta'`, `'indisponivel'` (rodando sem instalador, em
 * desenvolvimento) ou `'erro'`.
 */
export async function checkForUpdates() {
  if (!canCheckUpdates()) return { status: 'indisponivel' };

  try {
    return await bridge.checkForUpdates();
  } catch (error) {
    return { status: 'erro', message: error.message };
  }
}

/* ------------------------------------------------------------------ Clip */

/** O app sabe abrir as configurações de clip? (Desde o 1.1.0.) */
export function canOpenClipSettings() {
  return typeof bridge?.openDeviantSettings === 'function';
}

/** O app sabe salvar clip a pedido da página? (Desde o 1.2.0.) */
export function canSaveClip() {
  return typeof bridge?.saveClip === 'function';
}

export function openClipSettings() {
  bridge?.openDeviantSettings?.().catch?.(() => {});
}

/** `{ ligado, estado, hotkey, jogo }`, ou `null` sem o app. */
export async function clipStatus() {
  if (typeof bridge?.clipStatus !== 'function') return null;
  try {
    return await bridge.clipStatus();
  } catch {
    return null;
  }
}

/** Salva os últimos segundos do jogo. `{ ok, motivo, mensagem, jogo }`. */
export async function saveClip() {
  if (!canSaveClip()) return { ok: false, motivo: 'indisponivel', mensagem: null, jogo: null };
  try {
    return await bridge.saveClip();
  } catch (error) {
    return { ok: false, motivo: 'erro', mensagem: error.message, jogo: null };
  }
}

/**
 * Avisos do app: `{ tipo: 'salvo', jogo }`, `{ tipo: 'falhou', mensagem }` e
 * `{ tipo: 'estado', ligado, estado, hotkey, jogo }`. Devolve o cancelamento.
 */
export function onClip(handler) {
  if (typeof bridge?.onClip !== 'function') return () => {};
  return bridge.onClip(handler);
}

/** Desliga o capturador nativo ao fim da transmissão. */
export async function stopAppAudio() {
  try {
    await bridge?.stopAudio?.();
  } catch (error) {
    console.error('[concord] não foi possível parar o capturador', error);
  }
}
