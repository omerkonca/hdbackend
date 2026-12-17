const test = require('node:test');
const assert = require('node:assert');
const newsService = require('../src/services/newsService');

const page = (body) => `<body><div property="articleBody">
  <p>Programa katılmaya hak kazanan kişilerin isim listesi yayımlandı.</p>${body}
  <p>Adayların resmî duyuruları takip etmesi gerekiyor.</p></div></body>`;

test('kısa isimlerden oluşan liste eksiksiz alınır, aynı isim iki kez kalır', () => {
  const names = ['Ayşe Yılmaz', 'Can Ak', 'Abdullah Sami Uzunisimlioğlu', 'Can Ak'];
  const html = page(`<ol>${names.map((n) => `<li>\n<p>${n}</p>\n</li>`).join('')}</ol>`);
  const blocks = newsService.parseArticleHtmlToText(html).split('\n\n');
  assert.strictEqual(blocks.length, 3);
  assert.strictEqual(blocks[1], names.map((n, i) => `${i + 1}. ${n}`).join('\n'));
});

test('tablo satırları korunur', () => {
  const html = page('<table><tr><th>Ürün</th><th>Fiyat</th></tr><tr><td>Fıstık</td><td>90 TL</td></tr></table>');
  assert.ok(newsService.parseArticleHtmlToText(html).includes('Ürün · Fiyat\nFıstık · 90 TL'));
});

test('ilgili haber bağlantıları metne karışmaz', () => {
  const html = page('<ul><li><a href="/a">Başka bir haber başlığı</a></li><li><a href="/b">İkinci haber başlığı</a></li></ul>');
  assert.strictEqual(newsService.parseArticleHtmlToText(html).split('\n\n').length, 2);
});
