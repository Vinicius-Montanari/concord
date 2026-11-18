/**
 * O tema: só dois valores valem, e qualquer outra coisa vira o padrão novo.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { THEMES, normalizeTheme } from '../../public/js/theme.js';

test('os dois temas existem, com nome para a tela', () => {
  assert.deepEqual(Object.keys(THEMES), ['cyberpunk', 'padrao']);
  assert.equal(THEMES.padrao, 'Padrão');
});

test('valor salvo inválido ou ausente cai no Cyberpunk', () => {
  assert.equal(normalizeTheme('padrao'), 'padrao');
  assert.equal(normalizeTheme('cyberpunk'), 'cyberpunk');
  for (const lixo of [null, undefined, '', 'claro', '<script>', 42]) {
    assert.equal(normalizeTheme(lixo), 'cyberpunk');
  }
});
