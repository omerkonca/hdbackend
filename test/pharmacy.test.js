// Nöbetçi eczane: yanlış günün eczanesi asla "bugün" diye gösterilmez.
const { test, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');

delete process.env.SUPABASE_SERVICE_ROLE_KEY;

let handler;
const helpersPath = require.resolve('../src/utils/helpers');
const realHelpers = require(helpersPath);
const respond = async (url, options) => handler(String(url), options || {});
require.cache[helpersPath].exports = { ...realHelpers, fetchWithTimeout: respond, fetchPage: respond };

const service = require('../src/services/pharmacyService');
const fcm = require('../src/services/fcmService');
const { isCurrentDuty } = require('../src/utils/pharmacyDutyLabels');
const PharmacyService = service.constructor;

const html = (body) => ({ ok: true, status: 200, text: async () => body });
const card = (date, name) =>
  `<div class="nobet-kart"><h4>${date} / OSMANİYE DÜZİÇİ<br><strong>${name} ECZANESI</strong></h4><p>YEŞİLOVA MAHALLESİ<br><a href="tel:"></a></p></div>`;
const at = (iso) => mock.timers.enable({ apis: ['Date'], now: new Date(iso) });

beforeEach(() => { handler = async () => { throw new Error('ağ yok'); }; });
afterEach(() => { mock.timers.reset(); mock.restoreAll(); });

test('asks the chamber for the explicit duty date', async () => {
  at('2026-12-25T11:27:00+03:00');
  let asked;
  handler = async (url, o) => { asked = o.body.get('tarih1'); return html(card(asked, 'SERKAN')); };
  const [p] = await new PharmacyService()._scrapeDutyPharmaciesChain();
  assert.equal(asked, '25.12.2026');
  assert.equal(p.name, 'SERKAN ECZANESİ');
  assert.ok(isCurrentDuty(p));
});

test('after midnight the previous evening is still on duty', async () => {
  at('2026-12-26T02:00:00+03:00');
  let asked;
  handler = async (url, o) => { asked = o.body.get('tarih1'); return html(card(asked, 'SERKAN')); };
  const [p] = await new PharmacyService()._scrapeDutyPharmaciesChain();
  assert.equal(asked, '25.12.2026');
  assert.ok(isCurrentDuty(p));
});

test('cards and sources from another day are rejected, all errors reported', async () => {
  at('2026-12-25T11:27:00+03:00');
  handler = async (url) => {
    if (url.includes('eczaciodasi')) return html(card('24.12.2026', 'SAGLAM'));
    if (url.includes('posta.com')) {
      return html('<i class="ecz-module-info-text">24 Aralık Perşembe akşamından</i><div class="ecz-module-pharmacy-item"><b class="ecz-module-pharmacy-name">Saglam Eczanesi</b></div>');
    }
    throw new Error('403');
  };
  await assert.rejects(new PharmacyService()._scrapeDutyPharmaciesChain(), /Eczacı Odası: .*Posta\/Milliyet: .*Jina: 403/);
});

test('local backup from another duty day is ignored', () => {
  at('2026-12-25T11:27:00+03:00');
  mock.method(fs, 'existsSync', () => true);
  const file = (updatedAt) => JSON.stringify({ updatedAt, pharmacies: [{ name: 'X' }] });
  let updatedAt = '2026-12-25T02:00:00+03:00';
  mock.method(fs, 'readFileSync', () => file(updatedAt));
  assert.equal(new PharmacyService().loadFromLocalFile(), null);
  updatedAt = '2026-12-25T09:00:00+03:00';
  assert.equal(new PharmacyService().loadFromLocalFile().length, 1);
});

test('weekday push goes out in the evening only, once, with the current pharmacy', async () => {
  const sent = [];
  mock.method(fcm, 'isFcmConfigured', () => true);
  mock.method(fcm, 'sendToTopic', async (topic, m) => { sent.push([topic, m.body]); });
  mock.method(fs, 'existsSync', () => false);
  mock.method(fs, 'writeFileSync', () => {});
  const s = new PharmacyService();
  const list = [
    { name: 'SAGLAM', dateLabel: 'Bugün', dateRange: '24 Aralık 2026' },
    { name: 'SERKAN', dateLabel: 'Bugün', dateRange: '25 Aralık 2026' },
  ];
  at('2026-12-25T09:00:00+03:00');
  await s.maybePushDutyPharmacy(list);
  assert.equal(sent.length, 0);
  mock.timers.setTime(Date.parse('2026-12-25T18:05:00+03:00'));
  await s.maybePushDutyPharmacy([list[0]]);
  assert.equal(sent.length, 0);
  await s.maybePushDutyPharmacy(list);
  await s.maybePushDutyPharmacy(list);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], 'pharmacy_plus');
  assert.match(sent[0][1], /^SERKAN/);
});

test('weekend push goes to everyone in the morning, not in the evening', async () => {
  const sent = [];
  mock.method(fcm, 'isFcmConfigured', () => true);
  mock.method(fcm, 'sendToTopic', async (topic, m) => { sent.push([topic, m.body]); });
  mock.method(fs, 'existsSync', () => false);
  mock.method(fs, 'writeFileSync', () => {});
  const list = [{ name: 'BÜYÜKMERT', dateLabel: 'Bugün', dateRange: '26 Aralık 2026' }];
  at('2026-12-26T18:05:00+03:00'); // Cumartesi
  await new PharmacyService().maybePushDutyPharmacy(list);
  assert.equal(sent.length, 0);
  mock.timers.setTime(Date.parse('2026-12-26T09:05:00+03:00'));
  await new PharmacyService().maybePushDutyPharmacy(list);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], 'news_duzici');
  assert.match(sent[0][1], /bugün nöbetçidir/);
});
