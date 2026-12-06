const test = require('node:test');
const assert = require('node:assert');
const svc0 = require('../src/services/eventService');
const svc = svc0.default || svc0;

test('Türkçe harfli aylar okunur (Aralık, Şubat, Mayıs, Ağustos, Eylül, Kasım)', () => {
  const months = { 'Aralık': 11, 'Şubat': 1, 'Mayıs': 4, 'Ağustos': 7, 'Eylül': 8, 'Kasım': 10, 'Ocak': 0 };
  for (const [name, idx] of Object.entries(months)) {
    const d = svc.parseBubiletDate(`13 ${name} Paz 20:30`);
    assert.ok(d, name);
    assert.strictEqual(d.getMonth(), idx, name);
    assert.strictEqual(d.getHours(), 20);
  }
});

test('çok seanslı kartta ilk seans saati alınır', () => {
  const d = svc.parseBubiletDate('26 Aralık Cts 15:30, 20:30');
  assert.strictEqual(d.getHours(), 15);
  assert.strictEqual(d.getMinutes(), 30);
});

test('3+ şehirde aynı mekanla görünen tanıtım etkinliği atılır', () => {
  const promo = (city) => ({ title: 'Ezhel - Live in Europe', location: 'Jane Sandanski Sports Center', city });
  const tour = (city, location) => ({ title: 'Emre Aydın Konseri', location, city });
  const out = svc.dropNationalPromos([
    promo('Adana'), promo('Hatay'), promo('Mersin'),
    tour('Adana', 'Çukurova Kongre'), tour('Mersin', 'Atatürk KM'), tour('Gaziantep', 'Şahinbey'),
  ]);
  assert.strictEqual(out.length, 3);
  assert.ok(out.every((e) => e.title === 'Emre Aydın Konseri'));
});
