const test = require('node:test');
const assert = require('node:assert');
const { isBlockedNewsItem, isBlockedUrl } = require('../src/utils/blockedPublishers');
const newsService = require('../src/services/newsService');

test('engelli yayıncı adı, bağlantısı ve görseli tanınır', () => {
  assert.ok(isBlockedUrl('https://www.sabirgazetesi.com/rss'));
  assert.ok(isBlockedNewsItem({ sourceName: 'Sabır Gazetesi Düziçi' }));
  assert.ok(isBlockedNewsItem({ images: ['https://sabirgazetesicom.teimg.com/a.jpg'] }));
  assert.ok(!isBlockedNewsItem({ sourceName: 'Hasret Gazetesi', sourceUrl: 'https://www.hasretgazetesi.com.tr/x' }));
});

test('engelli yayıncı kaynak listesine, çekime ve haber listesine giremez', async () => {
  const sources = await newsService.resolveSources();
  assert.ok(sources.length > 0);
  assert.ok(!sources.some((s) => isBlockedUrl(s.url)));
  await assert.rejects(newsService.fetchRss('https://www.sabirgazetesi.com/rss'), /Engelli/);
  await assert.rejects(newsService.fetchArticleHtml('https://www.sabirgazetesi.com/haber'), /Engelli/);
  const base = { summary: 'Düziçi', createdAt: new Date().toISOString(), category: 'Düziçi' };
  const out = newsService.mergeAndDedupeNews([
    { ...base, id: 'a', title: 'Düziçi yol çalışması başladı', sourceName: 'Sabır Gazetesi', sourceUrl: 'https://www.sabirgazetesi.com/a', imageUrl: 'https://x.com/a.jpg' },
    { ...base, id: 'b', title: 'Düziçi pazarı yenilendi', sourceName: 'Hasret Gazetesi', sourceUrl: 'https://www.hasretgazetesi.com.tr/b', imageUrl: 'https://x.com/b.jpg' },
  ], 10);
  assert.deepStrictEqual(out.map((x) => x.id), ['b']);
});
