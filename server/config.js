/**
 * Leitura e validação do environment.
 *
 * Não conhece HTTP nem salas. `loadConfig` é pura: recebe um objeto de ambiente
 * e devolve a configuração congelada, ou lança com mensagem clara. O processo
 * prefere morrer no boot a subir sem senha.
 */

class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function required(env, key) {
  const value = (env[key] ?? '').trim();
  if (!value) {
    throw new ConfigError(
      `Variável de ambiente ${key} é obrigatória e está vazia. ` +
        'Defina-a nas variáveis do serviço no Easypanel antes de subir.'
    );
  }
  return value;
}

function positiveInt(env, key, fallback) {
  const raw = (env[key] ?? '').trim();
  if (!raw) return fallback;

  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new ConfigError(`${key} deve ser um inteiro positivo. Recebido: "${raw}".`);
  }
  return value;
}

function list(env, key, fallback) {
  const raw = (env[key] ?? '').trim();
  if (!raw) return fallback;
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Monta a lista de servidores ICE entregue ao navegador.
 *
 * STUN sozinho resolve a maioria das redes domésticas. TURN entra apenas quando
 * as três variáveis estiverem preenchidas — meio TURN configurado é pior que
 * nenhum, porque o navegador tenta o relay e falha em silêncio.
 */
export function buildIceServers({ stunUrls, turnUrl, turnUsername, turnCredential }) {
  const servers = [];

  if (stunUrls.length > 0) {
    servers.push({ urls: stunUrls });
  }

  if (turnUrl && turnUsername && turnCredential) {
    servers.push({
      urls: turnUrl,
      username: turnUsername,
      credential: turnCredential,
    });
  }

  return servers;
}

export function loadConfig(env = process.env) {
  const accessPassword = required(env, 'ACCESS_PASSWORD');
  const sessionSecret = required(env, 'SESSION_SECRET');

  const turnUrl = (env.TURN_URL ?? '').trim();
  const turnUsername = (env.TURN_USERNAME ?? '').trim();
  const turnCredential = (env.TURN_CREDENTIAL ?? '').trim();

  const config = {
    accessPassword,
    sessionSecret,
    port: positiveInt(env, 'PORT', 3000),
    maxPeersPerRoom: positiveInt(env, 'MAX_PEERS_PER_ROOM', 5),
    sessionTtlDays: positiveInt(env, 'SESSION_TTL_DAYS', 7),
    stunUrls: list(env, 'STUN_URLS', ['stun:stun.l.google.com:19302']),
    turnUrl,
    turnUsername,
    turnCredential,
    // Cookie `Secure` quebraria o desenvolvimento local em http://localhost.
    // Em produção (Easypanel + Let's Encrypt) sempre há HTTPS.
    isProduction: (env.NODE_ENV ?? 'production') === 'production',
  };

  config.iceServers = buildIceServers(config);

  return Object.freeze(config);
}

export { ConfigError };
