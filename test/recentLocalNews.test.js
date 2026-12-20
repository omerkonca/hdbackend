const test = require('node:test');
const assert = require('node:assert');

// Veritabanına bağlanmadan çalışsın.
delete process.env.DATABASE_URL;
const newsService = require('../src/services/newsService');

const hoursAgo = (h) => new Date(Date.now() - h * 60 * 60 * 1000).toISOString();
const item = (id, title, h, extra = {}) => ({
  id,
  title,
  summary: '',
  imageUrl: 'https://example.com/a.jpg',
  sourceUrl: `https://example.com/${id}`,
  sourceName: 'Hasret Gazetesi',
  category: 'Düziçi',
  createdAt: hoursAgo(h),
  ...extra,
});

test("RSS'ten düşen yerel haber listede kalır", async () => {
  newsService.cache = {
    fetchedAt: 0,
    items: [
      item('iskur', 'Düziçi’de İŞKUR Sonuçları Açıklandı: 150 Kişi Seçildi', 2),
      item('eski', 'Düziçi Pazar Yeri Yenilendi', 24 * 8),
      item('ulusal', 'Ankara’da toplantı yapıldı', 1, { category: 'Türkiye' }),
    ],
  };
  const rss = [item('yeni', 'Düziçi Belediyesi Park Açtı', 0.5)];
  const recent = await newsService.getRecentLocalNews();
  const merged = newsService.mergeRecentLocalNews(rss, recent, 120);
  assert.deepStrictEqual(merged.map((x) => x.id), ['yeni', 'iskur']);
});

test("RSS'te duran haber iki kez eklenmez", async () => {
  const title = 'Düziçi’de İŞKUR Sonuçları Açıklandı: 150 Kişi Seçildi';
  newsService.cache = { fetchedAt: 0, items: [item('iskur', title, 2)] };
  const recent = await newsService.getRecentLocalNews();
  const merged = newsService.mergeRecentLocalNews([item('iskur', title, 2)], recent, 120);
  assert.strictEqual(merged.length, 1);
});
