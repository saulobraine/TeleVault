'use strict';

/**
 * Placeholder test cases for TeleDrive CfApi Phase 1
 * Covers hidratação/desidratação/pin (hydration/dehydration/pin) of Placeholders
 */

const test = require('node:test');
const assert = require('node:assert/strict');

/**
 * Helper: simulador de cache de placeholders local
 * Mantém estado de quais arquivos estão "hidratados" (presença total)
 * versus "desidratados" (apenas placeholder, conteúdo sob demanda).
 */
class PlaceholderCache {
  constructor() {
    this.files = new Map(); // path -> { size, hydrated: boolean, pinned: boolean, encSize }
  }

  hydrate(path, { size, encSize, pinned = false } = {}) {
    const existing = this.files.get(path);
    if (existing) {
      existing.hydrated = true;
      existing.size = size ?? existing.size;
      existing.encSize = encSize ?? existing.encSize;
      existing.pinned = pinned;
      return { path, hydrated: true, pinned: existing.pinned };
    }
    this.files.set(path, { size, encSize, hydrated: true, pinned });
    return { path, hydrated: true, pinned };
  }

  dehydrate(path) {
    const existing = this.files.get(path);
    if (!existing) return null;
    if (existing.pinned) throw new Error('PLACEHOLDER_PINNED');
    existing.hydrated = false;
    return { path, hydrated: false };
  }

  pin(path) {
    const existing = this.files.get(path);
    if (!existing) throw new Error('PLACEHOLDER_NOT_FOUND');
    existing.pinned = true;
    return { path, pinned: true };
  }

  unpin(path) {
    const existing = this.files.get(path);
    if (!existing) throw new Error('PLACEHOLDER_NOT_FOUND');
    existing.pinned = false;
    return { path, pinned: false };
  }

  status(path) {
    const existing = this.files.get(path);
    if (!existing) return { path, exists: false };
    return { path, exists: true, hydrated: existing.hydrated, pinned: existing.pinned, size: existing.size, encSize: existing.encSize };
  }
}

/**
 * Test Case: Hidratação - arquivo placeholder vira presença total
 * Quando o usuário acessa um arquivo desidratado, ele é baixado e fica totalmente presente.
 */
test('Placeholders: hidratação marca arquivo como totalmente presente', () => {
  const cache = new PlaceholderCache();
  const path = '/Documentos/Relatorio.pdf';

  const result = cache.hydrate(path, { size: 2 * 1024 * 1024, encSize: 2 * 1024 * 1024 + 56 });
  assert.equal(result.hydrated, true);
  assert.equal(result.pinned, false);

  const status = cache.status(path);
  assert.equal(status.exists, true);
  assert.equal(status.hydrated, true);
  assert.equal(status.size, 2 * 1024 * 1024);
});

/**
 * Test Case: Desidratação remove presença, mantendo apenas placeholder
 * Arquivos não acessados há muito tempo podem ser desidratados para liberar espaço.
 */
test('Placeholders: desidratação remove presença total', () => {
  const cache = new PlaceholderCache();
  const path = '/Fotos/antigo.jpg';

  cache.hydrate(path, { size: 5 * 1024 * 1024 });
  assert.equal(cache.status(path).hydrated, true);

  const result = cache.dehydrate(path);
  assert.equal(result.hydrated, false);
  assert.equal(cache.status(path).hydrated, false);
});

/**
 * Test Case: Pin impede desidratação
 * Arquivos fixados nunca são desidratados automaticamente.
 */
test('Placeholders: pin impede desidratação', () => {
  const cache = new PlaceholderCache();
  const path = '/Trabalho/importante.docx';

  cache.hydrate(path, { size: 1024 });
  cache.pin(path);

  assert.throws(() => cache.dehydrate(path), /PLACEHOLDER_PINNED/);
  assert.equal(cache.status(path).hydrated, true);
  assert.equal(cache.status(path).pinned, true);

  cache.unpin(path);
  assert.equal(cache.status(path).pinned, false);
  cache.dehydrate(path);
  assert.equal(cache.status(path).hydrated, false);
});

/**
 * Test Case: Pin em arquivo não existente falha
 */
test('Placeholders: pin falha em arquivo inexistente', () => {
  const cache = new PlaceholderCache();
  assert.throws(() => cache.pin('/inexistente.txt'), /PLACEHOLDER_NOT_FOUND/);
  assert.throws(() => cache.unpin('/inexistente.txt'), /PLACEHOLDER_NOT_FOUND/);
});

/**
 * Test Case: Desidratação de arquivo inexistente retorna null
 */
test('Placeholders: desidratação de arquivo inexistente', () => {
  const cache = new PlaceholderCache();
  assert.equal(cache.dehydrate('/nao-existe.txt'), null);
});

/**
 * Test Case: Status de arquivo não rastreado
 */
test('Placeholders: status de arquivo não rastreado', () => {
  const cache = new PlaceholderCache();
  const status = cache.status('/qualquer-coisa.bin');
  assert.equal(status.exists, false);
});

module.exports = { PlaceholderCache };