const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { collectImageCandidates, composeCollage, layoutFor, isUsableUrl } = require('../src/utils/bulletinCollage');

test('isUsableUrl logo, yer tutucu ve yerel kapakları eler', () => {
  assert.equal(isUsableUrl('https://x.com/haber/foto.jpg'), true);
  assert.equal(isUsableUrl('assets/images/ai_reporter_cover.jpg'), false);
  assert.equal(isUsableUrl('https://x.com/logo.png'), false);
  assert.equal(isUsableUrl('https://x.com/a.svg'), false);
  assert.equal(isUsableUrl(null), false);
});

test('collectImageCandidates her olaydan tek ve tekil görsel alır', () => {
  const out = collectImageCandidates([
    { images: ['https://a/1.jpg', 'https://a/2.jpg'] },
    { imageUrl: 'https://a/1.jpg', images: ['https://a/3.jpg'] },
    { images: [] },
    { image_url: 'https://a/logo.png' },
  ]);
  assert.deepEqual(out, ['https://a/1.jpg', 'https://a/3.jpg']);
});

test('layoutFor kareleri tuvalin içinde tutar', () => {
  for (let n = 1; n <= 4; n++) {
    const slots = layoutFor(n);
    assert.equal(slots.length, n);
    for (const s of slots) {
      assert.ok(s.left >= 0 && s.top >= 0);
      assert.ok(s.left + s.width <= 1200 && s.top + s.height <= 675);
    }
  }
});

test('composeCollage 1-4 görselden 1200x675 JPEG üretir', async () => {
  const colors = ['#e11d48', '#2563eb', '#16a34a', '#f59e0b'];
  const bufs = await Promise.all(
    colors.map((c, i) =>
      sharp({ create: { width: 640 + i * 100, height: 480, channels: 3, background: c } }).jpeg().toBuffer(),
    ),
  );
  for (let n = 1; n <= 4; n++) {
    const out = await composeCollage(bufs.slice(0, n));
    const meta = await sharp(out).metadata();
    assert.equal(meta.format, 'jpeg');
    assert.equal(meta.width, 1200);
    assert.equal(meta.height, 675);
  }
});
