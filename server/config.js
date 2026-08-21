/**
 * Leitura e validação do environment.
 *
 * Não conhece HTTP nem salas. `loadConfig` é pura: recebe um objeto de ambiente
 * e devolve a configuração congelada, ou lança com mensagem clara. O processo
 * prefere morrer no boot a subir sem senha.
 */

import { readFileSync } from 'node:fs';

class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * Lê um `.env` do diretório do projeto, se houver, sem dependência externa.
 *
 * Serve só ao desenvolvimento local: no Easypanel as variáveis chegam pelo
 * ambiente de verdade. O que já está em `process.env` sempre vence — um
 * arquivo esquecido no disco não pode sobrepor a configuração do container.
 */
export function loadDotEnv(filePath, env = process.env) {
  let contents;
  try {
    contents = readFileSync(filePath, 'utf8');
  } catch {
    return env;
  }

  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const separator = trimmed.indexOf('=');
    if (separator < 1) continue;

    const key = trimmed.slice(0, separator).trim();
    if (key in env) continue;

    let value = trimmed.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    env[key] = value;
  }

  return env;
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
