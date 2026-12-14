/**
 * Akşam bülteni kapağı: o gün bültene giren haberlerin kendi görsellerini
 * tek bir 16:9 kolajda birleştirir ve Supabase deposuna yükler.
 *
 * 1 görsel → tam kare, 2 → yan yana, 3 → solda büyük + sağda iki küçük, 4 → 2x2.
 * Görsel bulunamazsa veya yükleme başarısız olursa null döner; çağıran taraf
 * sabit kapağa düşer.
 */
const crypto = require('crypto');
const fetch = require('node-fetch');
const { getSupabaseAdmin } = require('./supabaseAdmin');

let sharp = null;
try {
  sharp = require('sharp');
} catch (_) {
  sharp = null;
}

const BUCKET = 'city-assets';
const WIDTH = 1200;
const HEIGHT = 675;
const GAP = 6;
const MAX_TILES = 4;
const MAX_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 8000;
const MIN_SOURCE_SIDE = 200;

/** Logo, ikon, yer tutucu gibi habere ait olmayan görselleri ele */
function isUsableUrl(url) {
  if (typeof url !== 'string') return false;
  const u = url.trim();
  if (!/^https?:\/\//i.test(u)) return false;
  return !/ai_reporter_cover|placeholder|default[-_]?image|no[-_]?image|logo|favicon|avatar|\.svg(\?|$)|\.gif(\?|$)/i.test(u);
}

/** Haberlerden (bülten sırasıyla) tekil görsel adaylarını çıkarır */
function collectImageCandidates(newsList, limit = MAX_TILES * 3) {
  const seen = new Set();
  const out = [];
  for (const n of newsList || []) {
    if (!n) continue;
    const urls = [n.imageUrl, n.image_url, ...(Array.isArray(n.images) ? n.images : [])];
    // Her haberden yalnızca bir görsel: kolaj farklı olayları göstersin
    const pick = urls.find((u) => isUsableUrl(u) && !seen.has(u.trim()));
    if (!pick) continue;
    seen.add(pick.trim());
    out.push(pick.trim());
    if (out.length >= limit) break;
  }
  return out;
}

async function fetchImage(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; HepsiDuziciBot/1.0)' },
      size: MAX_BYTES,
    });
    if (!res.ok) return null;
    const type = String(res.headers.get('content-type') || '');
    if (type && !type.startsWith('image/') && !type.includes('octet-stream')) return null;
    const buf = await res.buffer();
    const meta = await sharp(buf, { failOn: 'none' }).metadata();
    if (!meta.width || !meta.height) return null;
    if (meta.width < MIN_SOURCE_SIDE || meta.height < MIN_SOURCE_SIDE) return null;
    return buf;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Kolajdaki her karenin konumu ve boyutu */
function layoutFor(count) {
  const half = Math.floor((WIDTH - GAP) / 2);
  const halfH = Math.floor((HEIGHT - GAP) / 2);
  const rightX = half + GAP;
  const bottomY = halfH + GAP;
  switch (count) {
    case 1:
      return [{ left: 0, top: 0, width: WIDTH, height: HEIGHT }];
    case 2:
      return [
        { left: 0, top: 0, width: half, height: HEIGHT },
        { left: rightX, top: 0, width: WIDTH - rightX, height: HEIGHT },
      ];
    case 3: {
      const bigW = Math.round(WIDTH * 0.6);
      const sideX = bigW + GAP;
      return [
        { left: 0, top: 0, width: bigW, height: HEIGHT },
        { left: sideX, top: 0, width: WIDTH - sideX, height: halfH },
        { left: sideX, top: bottomY, width: WIDTH - sideX, height: HEIGHT - bottomY },
      ];
    }
    default:
      return [
        { left: 0, top: 0, width: half, height: halfH },
        { left: rightX, top: 0, width: WIDTH - rightX, height: halfH },
        { left: 0, top: bottomY, width: half, height: HEIGHT - bottomY },
        { left: rightX, top: bottomY, width: WIDTH - rightX, height: HEIGHT - bottomY },
      ];
  }
}

/** Görsel tamponlarından kolaj JPEG'i üretir */
async function composeCollage(buffers) {
  const tiles = buffers.slice(0, MAX_TILES);
  const slots = layoutFor(tiles.length);
  const layers = await Promise.all(
    tiles.map(async (buf, i) => {
      const slot = slots[i];
      const input = await sharp(buf, { failOn: 'none' })
        .rotate()
        .resize(slot.width, slot.height, { fit: 'cover', position: sharp.strategy.attention })
        .toBuffer();
      return { input, left: slot.left, top: slot.top };
    }),
  );
  return sharp({
    create: { width: WIDTH, height: HEIGHT, channels: 3, background: '#0b1220' },
  })
    .composite(layers)
    .jpeg({ quality: 82, mozjpeg: true })
    .toBuffer();
}

/**
 * Bültenin haberlerinden kolaj üretip yükler.
 * @param {object[]} newsList bülten sırasıyla haberler (imageUrl/images alanlı)
 * @param {string} targetDate YYYY-MM-DD
 * @returns {Promise<{url: string, count: number, sources: string[]} | null>}
 */
async function buildBulletinCollage(newsList, targetDate) {
  if (!sharp) return null;
  const candidates = collectImageCandidates(newsList);
  if (!candidates.length) return null;

  // Sırayı koruyarak indir; ilk 4 sağlam görselde dur
  const picked = [];
  for (let i = 0; i < candidates.length && picked.length < MAX_TILES; i += MAX_TILES) {
    const batch = candidates.slice(i, i + MAX_TILES);
    const bufs = await Promise.all(batch.map(fetchImage));
    bufs.forEach((buf, j) => {
      if (buf && picked.length < MAX_TILES) picked.push({ url: batch[j], buf });
    });
  }
  if (!picked.length) return null;

  const jpeg = await composeCollage(picked.map((p) => p.buf));

  const db = getSupabaseAdmin();
  const base = process.env.SUPABASE_URL || require('../config').SUPABASE_URL;
  if (!db || !base) return null;
  const hash = crypto.createHash('sha1').update(picked.map((p) => p.url).join('|')).digest('hex').slice(0, 8);
  const name = `ai-bulletin/${targetDate}-${hash}.jpg`;
  const { error } = await db.storage.from(BUCKET).upload(name, jpeg, {
    contentType: 'image/jpeg',
    cacheControl: '31536000',
    upsert: true,
  });
  if (error) throw new Error(`kolaj yüklenemedi: ${error.message}`);

  return {
    url: `${base}/storage/v1/object/public/${BUCKET}/${name}`,
    count: picked.length,
    sources: picked.map((p) => p.url),
  };
}

module.exports = { buildBulletinCollage, collectImageCandidates, composeCollage, layoutFor, isUsableUrl };
