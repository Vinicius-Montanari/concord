import test from 'node:test';
import assert from 'node:assert/strict';

import { loadConfig, buildIceServers, ConfigError } from '../config.js';

// Em produção o ANNOUNCED_IP é obrigatório, e a maioria dos casos aqui não é
// sobre isso — daí o mínimo ser um ambiente de desenvolvimento.
const MINIMO = { ACCESS_PASSWORD: 'senha', SESSION_SECRET: 'segredo', NODE_ENV: 'development' };

test('faltando senha, o boot falha com mensagem que aponta o caminho', () => {
  assert.throws(() => loadConfig({ SESSION_SECRET: 'x' }), (error) => {
    assert.ok(error instanceof ConfigError);
    assert.match(error.message, /ACCESS_PASSWORD/);
    assert.match(error.message, /Easypanel/);
    return true;
  });
});

test('faltando segredo de sessão, o boot falha', () => {
  assert.throws(() => loadConfig({ ACCESS_PASSWORD: 'x' }), ConfigError);
});

test('variável só com espaços conta como vazia', () => {
  assert.throws(() => loadConfig({ ...MINIMO, ACCESS_PASSWORD: '   ' }), ConfigError);
});

test('padrões entram quando o opcional não vem', () => {
  const config = loadConfig(MINIMO);

  assert.equal(config.port, 3000);
  assert.equal(config.maxPeersPerRoom, 5);
  assert.equal(config.sessionTtlDays, 7);
  assert.equal(config.mediaPort, 44444);
  assert.deepEqual(config.stunUrls, ['stun:stun.l.google.com:19302']);
});

test('em produção, sem ANNOUNCED_IP o boot falha explicando o efeito', () => {
  assert.throws(
    () => loadConfig({ ACCESS_PASSWORD: 'senha', SESSION_SECRET: 'segredo' }),
    (error) => {
      assert.ok(error instanceof ConfigError);
      assert.match(error.message, /ANNOUNCED_IP/);
      // A mensagem precisa dizer o sintoma, senão o deploy quebra em silêncio.
      assert.match(error.message, /v[ií]deo nunca aparece/);
      return true;
    }
  );
});

test('em produção, com ANNOUNCED_IP o boot passa', () => {
  const config = loadConfig({
    ACCESS_PASSWORD: 'senha',
    SESSION_SECRET: 'segredo',
    ANNOUNCED_IP: '203.0.113.10',
  });

  assert.equal(config.announcedIp, '203.0.113.10');
  assert.equal(config.isProduction, true);
});

test('em desenvolvimento o endereço anunciado cai no laço local', () => {
  assert.equal(loadConfig(MINIMO).announcedIp, '127.0.0.1');
});

test('MEDIA_PORT inválida é recusada no boot', () => {
  assert.throws(() => loadConfig({ ...MINIMO, MEDIA_PORT: 'abc' }), ConfigError);
  assert.throws(() => loadConfig({ ...MINIMO, MEDIA_PORT: '0' }), ConfigError);
});

test('números inválidos são recusados no boot em vez de virar NaN', () => {
  assert.throws(() => loadConfig({ ...MINIMO, PORT: 'abc' }), ConfigError);
  assert.throws(() => loadConfig({ ...MINIMO, MAX_PEERS_PER_ROOM: '0' }), ConfigError);
  assert.throws(() => loadConfig({ ...MINIMO, MAX_PEERS_PER_ROOM: '-3' }), ConfigError);
  assert.throws(() => loadConfig({ ...MINIMO, SESSION_TTL_DAYS: '1.5' }), ConfigError);
});

test('STUN_URLS aceita lista separada por vírgula', () => {
  const config = loadConfig({ ...MINIMO, STUN_URLS: 'stun:a:1, stun:b:2 ,' });
  assert.deepEqual(config.stunUrls, ['stun:a:1', 'stun:b:2']);
});

test('sem TURN configurado, a lista de ICE tem só STUN', () => {
  const config = loadConfig(MINIMO);

  assert.equal(config.iceServers.length, 1);
  assert.deepEqual(config.iceServers[0], { urls: ['stun:stun.l.google.com:19302'] });
});

test('com as três variáveis de TURN, o relay entra na lista', () => {
  const config = loadConfig({
    ...MINIMO,
    TURN_URL: 'turn:relay.exemplo.com:3478',
    TURN_USERNAME: 'usuario',
    TURN_CREDENTIAL: 'senha',
  });

  assert.equal(config.iceServers.length, 2);
  assert.deepEqual(config.iceServers[1], {
    urls: 'turn:relay.exemplo.com:3478',
    username: 'usuario',
    credential: 'senha',
  });
});

test('TURN pela metade é ignorado — pior que não ter, porque falha em silêncio', () => {
  const semSenha = buildIceServers({
    stunUrls: ['stun:a:1'],
    turnUrl: 'turn:b:2',
    turnUsername: 'user',
    turnCredential: '',
  });

  assert.equal(semSenha.length, 1);
  assert.equal(semSenha[0].urls[0], 'stun:a:1');
});

test('a configuração é congelada contra alteração acidental em runtime', () => {
  const config = loadConfig(MINIMO);
  assert.throws(() => {
    config.accessPassword = 'outra';
  }, TypeError);
});

test('token de publicação do app curto demais impede o boot', () => {
  // Quem tem o token sobe um instalador no PC de todo mundo.
  assert.throws(() => loadConfig({ ...MINIMO, DESKTOP_UPLOAD_TOKEN: 'curto' }), ConfigError);
  assert.equal(loadConfig(MINIMO).desktopUploadToken, '');
  assert.equal(loadConfig({ ...MINIMO, DESKTOP_UPLOAD_TOKEN: 'x'.repeat(32) }).desktopUploadToken.length, 32);
});

test('o login lembrado dura um ano por padrão', () => {
  assert.equal(loadConfig(MINIMO).rememberTtlDays, 365);
});
