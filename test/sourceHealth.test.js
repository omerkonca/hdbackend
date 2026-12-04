const { test } = require('node:test');
const assert = require('node:assert/strict');

delete process.env.SUPABASE_SERVICE_ROLE_KEY;
const health = require('../src/services/sourceHealth');

const row = (source) => health.snapshot().find((r) => r.source === source);

test('failure streak starts once and is cleared by a success', () => {
  health.recordFailure('t1', new Error('HTTP 503'));
  const firstSince = row('t1').failing_since;
  health.recordFailure('t1', 'zaman aşımı');
  assert.equal(row('t1').failing_since, firstSince);
  assert.equal(row('t1').consecutive_failures, 2);
  assert.equal(row('t1').last_error, 'zaman aşımı');

  health.recordSuccess('t1', '12 eczane');
  assert.equal(row('t1').failing_since, null);
  assert.equal(row('t1').consecutive_failures, 0);
  assert.equal(row('t1').detail, '12 eczane');
  assert.ok(row('t1').last_failure_at); // geçmiş hata bilgisi kalır
});

test('known sources get a readable label', () => {
  health.recordSuccess('pharmacy');
  assert.equal(row('pharmacy').label, 'Nöbetçi eczaneler');
});
