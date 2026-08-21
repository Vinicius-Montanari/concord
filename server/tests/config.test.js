import test from 'node:test';
import assert from 'node:assert/strict';

import { loadConfig, buildIceServers, ConfigError } from '../config.js';

const MINIMO = { ACCESS_PASSWORD: 'senha', SESSION_SECRET: 'segredo' };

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
  assert.deepEqual(config.stunUrls, ['stun:stun.l.google.com:19302']);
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
