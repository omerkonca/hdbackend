// AFAD saatleri UTC'dir: Kandilli'de 18:05:44 TSİ olan deprem AFAD'da "15:05:45".
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseAfadUtc, toTurkeyDateString } = require('../src/services/earthquakeService');

test('AFAD date without zone is parsed as UTC', () => {
  assert.equal(new Date(parseAfadUtc('2026-12-04T15:05:45')).toISOString(), '2026-12-04T15:05:45.000Z');
  assert.equal(new Date(parseAfadUtc('2026-12-04 15:05:45')).toISOString(), '2026-12-04T15:05:45.000Z');
});

test('explicit zones are respected, garbage gives 0', () => {
  assert.equal(new Date(parseAfadUtc('2026-12-04T18:05:45+03:00')).toISOString(), '2026-12-04T15:05:45.000Z');
  assert.equal(parseAfadUtc(''), 0);
  assert.equal(parseAfadUtc('dün akşam'), 0);
});

test('display string is Turkey time', () => {
  assert.equal(toTurkeyDateString(Date.parse('2026-12-04T15:05:45Z')), '2026-12-04 18:05:45');
  assert.equal(toTurkeyDateString(Date.parse('2026-12-31T22:30:00Z')), '2027-01-01 01:30:00');
});
