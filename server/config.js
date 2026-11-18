/**
 * Leitura e validação do environment.
 *
 * Não conhece HTTP nem salas. `loadConfig` é pura: recebe um objeto de ambiente
 * e devolve a configuração congelada, ou lança com mensagem clara. O processo
 * prefere morrer no boot a subir sem senha.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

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
    // Quanto dura o login de quem marca "manter conectado". Se renova sozinho
    // enquanto a pessoa usa, então na prática só expira depois de um ano parado.
    rememberTtlDays: positiveInt(env, 'REMEMBER_TTL_DAYS', 365),

    // Onde ficam os instaladores do app desktop e o latest.yml que o app
    // consulta. Precisa ser um volume no Easypanel, senão cada deploy apaga.
    desktopReleasesDir: path.resolve((env.DESKTOP_RELEASES_DIR ?? '').trim() || 'releases'),
    // Sem token, publicar fica desligado: ninguém sobe instalador nenhum.
    desktopUploadToken: (env.DESKTOP_UPLOAD_TOKEN ?? '').trim(),
    desktopMaxUploadMb: positiveInt(env, 'DESKTOP_MAX_UPLOAD_MB', 400),
    stunUrls: list(env, 'STUN_URLS', ['stun:stun.l.google.com:19302']),
    turnUrl,
    turnUsername,
    turnCredential,
    // Cookie `Secure` quebraria o desenvolvimento local em http://localhost.
    // Em produção (Easypanel + Let's Encrypt) sempre há HTTPS.
    isProduction: (env.NODE_ENV ?? 'production') === 'production',

    // Porta única por onde toda a mídia entra e sai. Precisa estar publicada
    // como UDP no serviço do Easypanel, na seção Ports.
    mediaPort: positiveInt(env, 'MEDIA_PORT', 44444),

    // Ponto de partida da estimativa de banda ao distribuir a mídia, em bits
    // por segundo. Sobe sozinha a partir daqui.
    initialBitrate: positiveInt(env, 'INITIAL_BITRATE', 12_000_000),
  };

  /**
   * O endereço que o servidor anuncia aos navegadores para receber mídia.
   *
   * Sem ele, o mediasoup anuncia o IP interno do container — que nenhum
   * navegador de fora alcança — e a conexão morre em silêncio, com a sala
   * carregando normalmente e nenhum vídeo aparecendo. É o erro de deploy mais
   * caro deste projeto, então em produção ele é obrigatório.
   */
  const announcedIp = (env.ANNOUNCED_IP ?? '').trim();

  if (config.isProduction && !announcedIp) {
    throw new ConfigError(
      'ANNOUNCED_IP é obrigatória em produção: é o IP público do VPS, o endereço ' +
        'que os navegadores usam para enviar e receber vídeo. Sem ela a sala abre ' +
        'e o vídeo nunca aparece.'
    );
  }

  config.announcedIp = announcedIp || '127.0.0.1';

  config.iceServers = buildIceServers(config);

  // Token curto demais vira senha adivinhável para publicar um instalador no
  // PC de todo mundo. Melhor recusar o boot do que aceitar.
  if (config.desktopUploadToken && config.desktopUploadToken.length < 24) {
    throw new ConfigError(
      'DESKTOP_UPLOAD_TOKEN precisa ter pelo menos 24 caracteres. Gere com: ' +
        `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
    );
  }

  return Object.freeze(config);
}

export { ConfigError };
