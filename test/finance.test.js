// Döviz/altın ve Düziçi kuyumcu fiyatları: doğru hesap, sahte veri yok.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

delete process.env.SUPABASE_SERVICE_ROLE_KEY; // sağlık kaydı Supabase'e yazmasın
delete process.env.DUZICI_GOLD_FACTORS;

let responses = {};
const helpersPath = require.resolve('../src/utils/helpers');
const realHelpers = require(helpersPath);
require.cache[helpersPath].exports = {
  ...realHelpers,
  fetchWithTimeout: async (url) => {
    const key = Object.keys(responses).find((k) => url.includes(k));
    if (!key || responses[key] instanceof Error) throw responses[key] || new Error(`ağ yok: ${url}`);
    return { ok: true, status: 200, json: async () => responses[key] };
  },
};

const finance = require('../src/services/financeService');
const { FinanceService, parseTrNumber } = finance;
const health = require('../src/services/sourceHealth');

const TRUNCGIL_V4 = {
  Update_Date: '2026-12-04 17:14:01',
  USD: { Buying: 50.8, Selling: 50.88, Change: 0.12 },
  EUR: { Buying: 55.0, Selling: 55.09, Change: -0.2 },
  GRA: { Buying: 6114.69, Selling: 6115.51, Change: -0.12 },
  GUMUS: { Buying: 74.6, Selling: 74.71, Change: -0.83 },
  YIA: { Buying: 5635.55, Selling: 5841.42, Change: 0.56 },
};

beforeEach(() => {
  responses = {};
});

test('Turkish number formats parse', () => {
  assert.equal(parseTrNumber('6.079,89'), 6079.89);
  assert.equal(parseTrNumber('%-0,70'), -0.7);
  assert.equal(parseTrNumber(12.5), 12.5);
  assert.ok(Number.isNaN(parseTrNumber(null)));
});

test('Düziçi prices reproduce the Kuyumcular Birliği screen (04.12.2026)', () => {
  const s = new FinanceService();
  const rows = Object.fromEntries(
    s.buildDuziciItems({ buy: 5635.55, sell: 5841.42, change: 0.56 }).map((i) => [i.code, [i.buy, i.sell]]),
  );
  assert.deepEqual(rows, {
    DZ_22AYAR: [5550, 5850],
    DZ_CEYREK: [9850, 10100],
    DZ_YARIM: [19700, 20200],
    DZ_CUMHURIYET: [39400, 40400],
  });
});

test('Düziçi prices are rounded to 50 TL and tagged as estimates', () => {
  const items = new FinanceService().buildDuziciItems({ buy: 6000, sell: 6200, change: 1 });
  for (const i of items) {
    assert.equal(i.buy % 50, 0);
    assert.equal(i.sell % 50, 0);
    assert.equal(i.group, 'duzici');
    assert.ok(i.buy < i.sell);
  }
});

test('broken 22 ayar data is rejected (no nonsense prices)', () => {
  const s = new FinanceService();
  const gram = { buy: 6114, sell: 6115 };
  assert.equal(s.validGold({ gram, ayar22: { buy: 5635, sell: 5841 } }), true);
  assert.equal(s.validGold({ gram, ayar22: { buy: 5841, sell: 5635 } }), false); // alış > satış
  assert.equal(s.validGold({ gram, ayar22: { buy: 100, sell: 120 } }), false); // orantısız
  assert.deepEqual(s.buildDuziciItems(null), []);
});

test('quotes come from Truncgil with real daily change (no invented %)', async () => {
  responses = { 'truncgil.com/v4': TRUNCGIL_V4 };
  const s = new FinanceService();
  const items = await s.getQuotes({ forceRefresh: true });
  const usd = items.find((i) => i.code === 'USD');
  assert.equal(usd.value, 50.88);
  assert.equal(usd.changePercent, 0.12);
  assert.equal(items.find((i) => i.code === 'GOLD').value, 6115.51);
  assert.equal(s.cache.duzici.length, 4);
});

test('all sources down: keeps last real values and does not move fetchedAt', async () => {
  responses = { 'truncgil.com/v4': TRUNCGIL_V4 };
  const s = new FinanceService();
  await s.getQuotes({ forceRefresh: true });
  const firstFetchedAt = s.cache.fetchedAt;

  responses = {}; // her şey çöktü
  const items = await s.getQuotes({ forceRefresh: true });
  assert.equal(items.find((i) => i.code === 'USD').value, 50.88);
  assert.equal(s.cache.fetchedAt, firstFetchedAt);
  assert.ok(health.snapshot().find((r) => r.source === 'finance').failing_since);
});

test('all sources down and nothing cached: throws instead of showing fake rates', async () => {
  await assert.rejects(new FinanceService().getQuotes({ forceRefresh: true }), /hicbiri yanit vermedi/);
});
