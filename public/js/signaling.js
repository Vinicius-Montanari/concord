/**
 * Cliente WebSocket da sinalização.
 *
 * Não conhece WebRTC nem DOM: entrega mensagens cruas e avisa quando a conexão
 * cai ou volta. Quem consome decide o que fazer com isso.
 *
 * Quando o socket cai, o servidor esquece o peer e emite ids novos na volta.
 * Por isso a reconexão não tenta continuar a sessão anterior: avisa 'offline',
 * quem escuta desmonta o mesh, e no 'online' tudo é remontado do zero.
 */

const BACKOFF_BASE_MS = 800;
const BACKOFF_MAX_MS = 15_000;

/** Fechamentos que o servidor faz de propósito. Insistir não resolveria. */
const FATAL_CLOSE_CODES = new Set([4001, 4002, 4003]);

export function createSignaling({ onMessage, onStatus }) {
  let socket = null;
  let attempt = 0;
  let retryTimer = null;
  let disposed = false;

  function endpoint() {
    const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
    return `${scheme}://${window.location.host}/`;
  }

  function scheduleRetry() {
    if (disposed) return;

    // Jitter evita que a sala inteira volte no mesmo milissegundo depois de
    // uma queda do servidor.
    const delay = Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_MAX_MS);
    const jittered = delay * (0.75 + Math.random() * 0.5);
    attempt += 1;

    onStatus?.('reconnecting', { inMs: Math.round(jittered), attempt });
    retryTimer = window.setTimeout(connect, jittered);
  }

  function connect() {
    if (disposed) return;

    retryTimer = null;
    onStatus?.(attempt === 0 ? 'connecting' : 'reconnecting', { attempt });

    socket = new WebSocket(endpoint());

    socket.addEventListener('open', () => {
      attempt = 0;
      onStatus?.('online', {});
    });

    socket.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      onMessage?.(message);
    });

    socket.addEventListener('close', (event) => {
      socket = null;
      onStatus?.('offline', { code: event.code });

      if (disposed) return;

      if (FATAL_CLOSE_CODES.has(event.code)) {
        onStatus?.('fatal', { code: event.code, reason: event.reason });
        return;
      }

      scheduleRetry();
    });

    // 'error' sempre vem seguido de 'close'; deixar o close conduzir evita
    // agendar duas reconexões para a mesma queda.
    socket.addEventListener('error', () => {});
  }

  connect();

  return {
    send(message) {
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(message));
        return true;
      }
      return false;
    },

    close() {
      disposed = true;
      if (retryTimer) window.clearTimeout(retryTimer);
      socket?.close(1000, 'saindo');
      socket = null;
    },
  };
}
