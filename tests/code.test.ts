import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanTitle, extractCodes, extractVideoIdFromStartPayload, normalizeCode } from '../src/services/code.ts';
import { isAdminApiKeyValid } from '../src/config.ts';

test('normalizes common JAV code separators and padding', () => {
  assert.equal(normalizeCode('adn 01'), 'ADN-001');
  assert.equal(normalizeCode('#abp_978'), 'ABP-978');
  assert.equal(normalizeCode('[star765]'), 'STAR-765');
  assert.equal(normalizeCode('not-a-code'), null);
});

test('extracts unique normalized codes from captions', () => {
  assert.deepEqual(extractCodes('ADN-001 and adn 001, plus ABP_978'), ['ADN-001', 'ABP-978']);
  assert.deepEqual(extractCodes('ordinary caption without a code'), []);
});

test('extracts release codes from multipart identity keys with upload anchors', () => {
  assert.deepEqual(extractCodes('ADN-001|sample release title|m12345'), ['ADN-001']);
  assert.deepEqual(extractCodes('ABP-978|another release|m98765'), ['ABP-978']);
});

test('removes a leading code from a title without losing the remaining title', () => {
  assert.equal(cleanTitle('ADN-001 - Sample title', 'ADN-001'), 'Sample title');
  assert.equal(cleanTitle('', 'ADN-001'), 'ADN-001');
});

test('extracts UUID and legacy numeric video IDs from website start payloads', () => {
  assert.equal(
    extractVideoIdFromStartPayload('v_e98a7050-8e14-4947-8ebd-dd463122454d'),
    'e98a7050-8e14-4947-8ebd-dd463122454d',
  );
  assert.equal(extractVideoIdFromStartPayload('v_12345'), '12345');
  assert.equal(extractVideoIdFromStartPayload('ADN-001'), null);
  assert.equal(extractVideoIdFromStartPayload('v_not-a-valid-id'), null);
});

test('rejects missing, short, and example admin API keys', () => {
  assert.equal(isAdminApiKeyValid(''), false);
  assert.equal(isAdminApiKeyValid('short-key'), false);
  assert.equal(isAdminApiKeyValid('change-this-to-a-long-random-secret'), false);
});

test('accepts admin API keys with at least 32 characters', () => {
  assert.equal(isAdminApiKeyValid('x'.repeat(32)), true);
  assert.equal(isAdminApiKeyValid('x'.repeat(64)), true);
});
