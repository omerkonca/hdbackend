const supabase = require('../utils/supabaseClient');
const { requireSupabaseAdmin } = require('../utils/supabaseAdmin');
const { getDbPool } = require('../utils/dbPool');
const weatherService = require('./weatherService');
const outageService = require('./outageService');
const roadClosureService = require('./roadClosureSyncService');
const obituaryService = require('./obituaryService');
const newsService = require('./newsService');
const eventService = require('./eventService');
const pharmacyService = require('./pharmacyService');
const fuelService = require('./fuelService');
const aiClient = require('./aiClient');
const fileService = require('./fileService');
const crypto = require('crypto');
const {
  clusterNews,
  buildCorpus,
  findUngrounded,
  scrubUngrounded,
  renderFullText,
} = require('../utils/bulletinHelpers');
const { buildBulletinCollage } = require('../utils/bulletinCollage');

/** Bülten için önce denenecek (daha güçlü) modeller — günde tek çağrı olduğu için maliyeti düşük */
const REPORTER_GEMINI_MODELS = String(process.env.AI_REPORTER_GEMINI_MODEL || 'gemini-2.5-pro')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);
const REPORTER_OPENAI_MODEL = process.env.AI_REPORTER_OPENAI_MODEL || undefined;

/** Önceki bülten bulunamazsa haber penceresi */
const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Uzun kesintide (sunucu kapalı vb.) en fazla bu kadar geriye gidilir */
const MAX_WINDOW_MS = 48 * 60 * 60 * 1000;

const TZ = 'Europe/Istanbul';

/** Temaya göre kapak havuzları — anlamlı + çeşitli Unsplash URL'leri */
const COVER_IMAGES = {
  rain: [
    'https://images.unsplash.com/photo-1515694346937-94d85e41e6f0?w=1200&q=80',
    'https://images.unsplash.com/photo-1428592953211-077101b2021b?w=1200&q=80',
    'https://images.unsplash.com/photo-1501691223387-dd050040307b?w=1200&q=80',
  ],
  hot: [
    'https://images.unsplash.com/photo-1507525428034-b723cf961d3e?w=1200&q=80',
    'https://images.unsplash.com/photo-1469474968028-56623f02e42e?w=1200&q=80',
    'https://images.unsplash.com/photo-1473496169904-658ba7c44d8a?w=1200&q=80',
    'https://images.unsplash.com/photo-1419833173245-82df1c7fd43d?w=1200&q=80',
  ],
  cold: [
    'https://images.unsplash.com/photo-1483921020237-2ff51e8e4b22?w=1200&q=80',
    'https://images.unsplash.com/photo-1491002052546-bf38f186af56?w=1200&q=80',
    'https://images.unsplash.com/photo-1457269449834-928af64c684d?w=1200&q=80',
  ],
  outage: [
    'https://images.unsplash.com/photo-1473346882829-8bf0c4e0e8e4?w=1200&q=80',
    'https://images.unsplash.com/photo-1558618666-fcd25c85cd64?w=1200&q=80',
    'https://images.unsplash.com/photo-1544620347-c4fd4a3d5957?w=1200&q=80',
  ],
  road: [
    'https://images.unsplash.com/photo-1544620347-c4fd4a3d5957?w=1200&q=80',
    'https://images.unsplash.com/photo-1515162816999-a0c47dc192f7?w=1200&q=80',
    'https://images.unsplash.com/photo-1449965408869-eaa3f722e40d?w=1200&q=80',
  ],
  event: [
    'https://images.unsplash.com/photo-1492684223066-81342ee5ff30?w=1200&q=80',
    'https://images.unsplash.com/photo-1533174072545-7a4b6ad7a6c3?w=1200&q=80',
    'https://images.unsplash.com/photo-1501281668745-f7f57925c3b4?w=1200&q=80',
  ],
  pharmacy: [
    'https://images.unsplash.com/photo-1587854692152-cbe660dbde88?w=1200&q=80',
    'https://images.unsplash.com/photo-1576602976047-174e57a47881?w=1200&q=80',
    'https://images.unsplash.com/photo-1631549916768-4119b2e5f926?w=1200&q=80',
  ],
  memorial: [
    'https://images.unsplash.com/photo-1490730141103-6cac27aaab94?w=1200&q=80',
    'https://images.unsplash.com/photo-1470252649378-9c29740c9fa8?w=1200&q=80',
  ],
  calm: [
    'https://images.unsplash.com/photo-1449824913935-59a10b8d2000?w=1200&q=80',
    'https://images.unsplash.com/photo-1480714378408-67cf0d13bc1b?w=1200&q=80',
    'https://images.unsplash.com/photo-1514565131-fce0801e5785?w=1200&q=80',
  ],
  city: [
    'https://images.unsplash.com/photo-1449824913935-59a10b8d2000?w=1200&q=80',
    'https://images.unsplash.com/photo-1477959858617-67f85b6b1aa9?w=1200&q=80',
    'https://images.unsplash.com/photo-1514565131-fce0801e5785?w=1200&q=80',
  ],
  news: [
    'https://images.unsplash.com/photo-1585829365295-ab7cd400c167?w=1200&q=80',
    'https://images.unsplash.com/photo-1504711434969-e33886168f5c?w=1200&q=80',
    'https://images.unsplash.com/photo-1495020689067-958852a7765e?w=1200&q=80',
  ],
};

function hashSeed(text) {
  const s = String(text || '');
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) >>> 0;
  }
  return h;
}

function turkeyDateParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

function formatTrDateLabel(isoDate) {
  try {
    const d = new Date(`${isoDate}T12:00:00+03:00`);
    return new Intl.DateTimeFormat('tr-TR', {
      timeZone: TZ,
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(d);
  } catch (_) {
    return isoDate;
  }
}

function normalizeTr(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/ı/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c');
}

/** ISO → TR saati "HH:MM" (veya boş). */
function formatTrClock(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return '';
    return new Intl.DateTimeFormat('tr-TR', {
      timeZone: TZ,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d);
  } catch (_) {
    return '';
  }
}

/** Kesinti hedef güne (TR) ilgili mi? */
function outageTouchesTargetDate(item, targetDate) {
  const dayStart = new Date(`${targetDate}T00:00:00+03:00`).getTime();
  const dayEnd = new Date(`${targetDate}T23:59:59+03:00`).getTime();

  const toMs = (v) => {
    if (!v) return NaN;
    const t = new Date(v).getTime();
    return Number.isFinite(t) ? t : NaN;
  };

  const start = toMs(item.startAt || item.date);
  const end = toMs(item.endAt);
  const published = toMs(item.publishedAt || item.createdAt);

  // start–end (veya end yoksa ~14 saat varsayımı) günü kesiyorsa
  if (Number.isFinite(start)) {
    const effectiveEnd = Number.isFinite(end) ? end : start + 14 * 60 * 60 * 1000;
    if (start <= dayEnd && effectiveEnd >= dayStart) return true;
  }

  // Bugün yayınlandı / kayda düştü
  if (Number.isFinite(published) && published >= dayStart && published <= dayEnd + 3 * 60 * 60 * 1000) {
    return true;
  }

  // Metinde "26 Ağustos" / "26.08.2026" geçiyorsa
  const blob = normalizeTr(`${item.title || ''} ${item.subtitle || ''} ${item.area || ''}`);
  const [, mm, dd] = String(targetDate).split('-');
  const dayNum = String(parseInt(dd, 10));
  const monthNames = {
    '01': 'ocak',
    '02': 'subat',
    '03': 'mart',
    '04': 'nisan',
    '05': 'mayis',
    '06': 'haziran',
    '07': 'temmuz',
    '08': 'agustos',
    '09': 'eylul',
    '10': 'ekim',
    '11': 'kasim',
    '12': 'aralik',
  };
  const monthName = monthNames[mm];
  if (monthName && new RegExp(`\\b${dayNum}\\s+${monthName}\\b`).test(blob)) return true;
  if (new RegExp(`\\b${dayNum}[./]${mm}([./]\\d{2,4})?\\b`).test(blob)) return true;

  return false;
}

function formatOutageLine(o, { finished = false } = {}) {
  const isGas = String(o.type || '').toUpperCase().includes('GAZ') || normalizeTr(o.title || '').includes('dogalgaz') || normalizeTr(o.title || '').includes('gaz');
  const type = isGas ? 'Doğalgaz' : (o.type || (normalizeTr(o.title || '').includes('su') ? 'Su' : 'Elektrik'));
  const area = String(o.area || '').trim();
  const title = String(o.title || 'Kesinti').trim();
  const start = formatTrClock(o.startAt);
  const end = formatTrClock(o.endAt);
  const when =
    start && end ? `${start}–${end}` : start ? `${start}'den itibaren` : end ? `${end}'e kadar` : '';
  const status = finished
    ? 'TAMAMLANDI (bugün yaşandı)'
    : o.status
      ? String(o.status)
      : 'Aktif/Planlı';
  const detail = String(o.subtitle || o.description || '').trim().slice(0, 160);
  const source = String(o.source || o.sourceName || '').trim();
  const parts = [
    `[${type}]`,
    area ? `${area}:` : null,
    title,
    when ? `(${when})` : null,
    `— ${status}`,
    detail ? `| ${detail}` : null,
    source ? `| Kaynak: ${source}` : null,
  ].filter(Boolean);
  return `- ${parts.join(' ')}`;
}

/** Uygulamada kart olarak gösterilecek sade kesinti kaydı */
function outageEntry(o, { finished = false } = {}) {
  const isGas = String(o.type || '').toUpperCase().includes('GAZ') || normalizeTr(o.title || '').includes('gaz');
  const type = isGas ? 'Doğalgaz' : (o.type || (normalizeTr(o.title || '').includes('su') ? 'Su' : 'Elektrik'));
  const start = formatTrClock(o.startAt);
  const end = formatTrClock(o.endAt);
  const when = start && end ? `${start}–${end}` : start ? `${start}'den itibaren` : end ? `${end}'e kadar` : '';
  const typeStr = String(type);
  return {
    type: typeStr.charAt(0).toLocaleUpperCase('tr-TR') + typeStr.slice(1).toLocaleLowerCase('tr-TR'),
    area: String(o.area || o.title || '').trim().slice(0, 160),
    when,
    finished,
  };
}

function isSundayTr(isoDate) {
  return new Date(`${isoDate}T12:00:00+03:00`).getUTCDay() === 0;
}

class AiReporterService {
  constructor() {
    this._generating = false;
    this._lastCompletedDate = null;
  }

  async checkAlreadyReportedToday(targetDate, todayId) {
    // 1. Direct PG Pool check
    const pool = getDbPool();
    if (pool) {
      try {
        const res = await pool.query('SELECT id FROM news_items WHERE id = $1 LIMIT 1', [todayId]);
        if (res.rows && res.rows.length > 0) return true;
      } catch (e) {
        console.warn('[ai-reporter] pg check existing error:', e.message);
      }
    }

    // 2. Supabase Admin check
    try {
      const db = requireSupabaseAdmin();
      if (db) {
        const { data: existing, error } = await db.from('news_items').select('id').eq('id', todayId).maybeSingle();
        if (!error && existing) return true;
      }
    } catch (e) {
      console.warn('[ai-reporter] supabase check existing error:', e.message);
    }

    // 3. News service cache / memory check
    try {
      const cached = (newsService.cache?.items || []).some(
        (x) => x.id === todayId || (x.id && x.id.startsWith('news-ai-reporter-') && x.createdAt && x.createdAt.startsWith(targetDate))
      );
      if (cached) return true;
    } catch (_) {}

    // 4. City content settings check
    try {
      const city = await fileService.readCityContent();
      if (city?.aiNewsSettings?.lastReporterDate === targetDate && city?.aiNewsSettings?.lastReporterOk === true) {
        return true;
      }
    } catch (_) {}

    return false;
  }

  async saveReporterStatus(patch = {}) {
    try {
      const city = await fileService.readCityContent();
      city.aiNewsSettings = {
        ...(city.aiNewsSettings || {}),
        ...patch,
        lastReporterAt: new Date().toISOString(),
      };
      await fileService.writeCityContent(city, { automated: true });
    } catch (err) {
      console.warn('[ai-reporter] status save failed:', err.message);
    }
  }

  async collectCitySnapshot(targetDate, { windowStartMs } = {}) {
    const snapshot = {
      outageList: [],
      outagesKnown: false,
      roadList: [],
      obituaryList: [],
      eventList: [],
      pharmacyList: [],
      fuelList: [],
      newsRefs: {},
      weatherTomorrow: null,
      weatherText: '',
      weatherHints: [],
      outagesText: '',
      outageCount: 0,
      closuresText: '',
      closureCount: 0,
      obituariesText: '',
      obituaryCount: 0,
      newsText: '',
      newsCount: 0,
      eventsText: '',
      eventCount: 0,
      pharmacyText: '',
      pharmacyCount: 0,
      fuelText: '',
      signals: [],
    };

    // 1. Weather
    try {
      const weather = await weatherService.getWeather();
      if (weather?.current) {
        const cond = String(weather.current.condition?.text || '');
        const temp = Number(weather.current.temp);
        const forecast = weather.forecast || [];
        // Akşam raporu: yarın öncelikli
        const tomorrow = forecast[1] || forecast[0];
        const dayAfter = forecast[2];
        const tonightLine = `Şu an (akşam): ${temp}°C (hissedilen ${weather.current.feelsLike}°C), ${cond}. Nem %${weather.current.humidity}.`;
        const tomorrowLine = tomorrow
          ? `YARIN (${tomorrow.date}): En yüksek ${tomorrow.maxTemp}°C / en düşük ${tomorrow.minTemp}°C — ${tomorrow.condition?.text || ''}`
          : 'Yarın tahmini yok.';
        const dayAfterLine = dayAfter
          ? `Öbür gün (${dayAfter.date}): En yüksek ${dayAfter.maxTemp}°C / en düşük ${dayAfter.minTemp}°C — ${dayAfter.condition?.text || ''}`
          : '';
        snapshot.weatherText = [tonightLine, tomorrowLine, dayAfterLine].filter(Boolean).join('\n');
        if (tomorrow) {
          snapshot.weatherTomorrow = {
            date: tomorrow.date,
            maxTemp: tomorrow.maxTemp,
            minTemp: tomorrow.minTemp,
            condition: tomorrow.condition?.text || '',
          };
        }

        const hintSource = normalizeTr(`${tomorrow?.condition?.text || ''} ${cond}`);
        const hintTemp = Number(tomorrow?.maxTemp ?? temp);
        if (/yagmur|saganak|firtina|yagis/.test(hintSource)) snapshot.weatherHints.push('rain');
        if (Number.isFinite(hintTemp) && hintTemp >= 32) snapshot.weatherHints.push('hot');
        if (Number.isFinite(hintTemp) && hintTemp <= 8) snapshot.weatherHints.push('cold');
        if (snapshot.weatherHints.length) snapshot.signals.push(...snapshot.weatherHints);
      }
    } catch (err) {
      console.warn('[ai-reporter] Weather fetch failed:', err.message);
    }

    // 2. Outages — tüm aktifler + bugünle ilgili history (tarih kayması / biten kayıtlar dahil)
    try {
      await outageService.getOutages({ forceRefresh: true });
      const activeRaw = (await outageService.getOutages()) || [];
      const historyRaw = outageService.getHistory() || [];

      // Yalnızca hedef günle (bugünle) doğrudan ilgili aktif veya planlı kesintiler
      const active = activeRaw.filter(
        (o) => o && o.isActive !== false && normalizeTr(o.status || '') !== 'tamamlandi' && outageTouchesTargetDate(o, targetDate),
      );

      const finishedToday = historyRaw.filter((o) => o && outageTouchesTargetDate(o, targetDate));

      const seen = new Set();
      const uniquePush = (list, item) => {
        const key = String(item.id || `${item.title}|${item.area}|${item.startAt || ''}`);
        if (seen.has(key)) return;
        seen.add(key);
        list.push(item);
      };

      const mergedActive = [];
      const mergedFinished = [];
      for (const o of active) uniquePush(mergedActive, o);
      for (const o of finishedToday) uniquePush(mergedFinished, o);

      snapshot.outageCount = mergedActive.length + mergedFinished.length;
      snapshot.outagesKnown = true;
      snapshot.outageList = [
        ...mergedActive.slice(0, 12).map((o) => outageEntry(o)),
        ...mergedFinished.slice(0, 12).map((o) => outageEntry(o, { finished: true })),
      ];
      snapshot.activeOutageCount = mergedActive.length;
      snapshot.finishedOutageCount = mergedFinished.length;

      console.log(
        `[ai-reporter] outages: active=${mergedActive.length} finishedToday=${mergedFinished.length} historyRaw=${historyRaw.length}`,
      );

      if (snapshot.outageCount > 0) {
        const lines = [];
        if (mergedActive.length) {
          lines.push('ŞU AN AKTİF / PLANLI:');
          lines.push(...mergedActive.slice(0, 12).map((o) => formatOutageLine(o)));
        }
        if (mergedFinished.length) {
          lines.push('BUGÜN YAŞANIP SONA EREN (veya bugünle ilgili tamamlanan):');
          lines.push(
            ...mergedFinished.slice(0, 12).map((o) => formatOutageLine(o, { finished: true })),
          );
        }
        snapshot.outagesText = lines.join('\n');
        snapshot.signals.push('outage');
      } else {
        snapshot.outagesText =
          'Bugün için aktif veya tamamlanmış elektrik/su/doğalgaz kesintisi kaydı YOK (kaynaklar tarandı).';
      }
    } catch (err) {
      console.warn('[ai-reporter] Outages fetch failed:', err.message);
      snapshot.outagesText =
        'Kesinti verisi alınamadı — "kesinti yok" yazma; veri eksik olduğunu belirt.';
    }

    // 3. Road closures
    try {
      const closures = await roadClosureService.getRoadClosures();
      const active = (closures || [])
        .filter((c) => {
          const s = normalizeTr(c.status || '');
          return s.includes('devam') || s.includes('aktif') || !s;
        })
        .slice(0, 10);
      snapshot.closureCount = active.length;
      snapshot.roadList = active.map((c) => ({
        title: String(c.title || '').trim(),
        subtitle: String(c.subtitle || '').trim(),
        status: String(c.status || 'Aktif'),
      }));
      if (active.length > 0) {
        snapshot.closuresText = active
          .map((c) => `- ${c.title}${c.subtitle ? ` (${c.subtitle})` : ''} — ${c.status || 'Aktif'}`)
          .join('\n');
        snapshot.signals.push('road');
      } else {
        snapshot.closuresText = 'Aktif yol kapama / yol çalışması kaydı yok.';
      }
    } catch (err) {
      console.warn('[ai-reporter] Closures fetch failed:', err.message);
    }

    // 4. Obituaries
    try {
      const obituaries = await obituaryService.getObituaries();
      const cutoff = Date.now() - 2 * 24 * 60 * 60 * 1000;
      const recent = (obituaries || [])
        .filter((o) => {
          const t = new Date(o.deathDate || o.createdAt || 0).getTime();
          return Number.isFinite(t) && t >= cutoff;
        })
        .slice(0, 8);
      snapshot.obituaryCount = recent.length;
      snapshot.obituaryList = recent.map((o) => ({
        name: String(o.fullName || '').trim(),
        date: o.deathDate ? String(o.deathDate).slice(0, 10) : '',
        address: String(o.condolenceAddress || '').trim(),
      }));
      if (recent.length > 0) {
        snapshot.obituariesText = recent
          .map(
            (o) =>
              `- ${o.fullName}` +
              (o.deathDate ? ` (${String(o.deathDate).slice(0, 10)})` : '') +
              (o.condolenceAddress ? ` — ${o.condolenceAddress}` : ''),
          )
          .join('\n');
        snapshot.signals.push('memorial');
      } else {
        snapshot.obituariesText = 'Son 48 saatte yeni vefat ilanı yok.';
      }
    } catch (err) {
      console.warn('[ai-reporter] Obituaries fetch failed:', err.message);
    }

    // 5. Local news — pencere içindeki TÜM Düziçi haberleri; Osmaniye kısa bağlam
    try {
      // Pencere: bir önceki bültenden bu yana (dün 20:00 sonrası haberler kaçmasın)
      const targetTime = Date.now();
      const startTime = Number.isFinite(windowStartMs)
        ? Math.max(windowStartMs, targetTime - MAX_WINDOW_MS)
        : targetTime - DEFAULT_WINDOW_MS;
      snapshot.windowStartIso = new Date(startTime).toISOString();
      const startIso = new Date(startTime).toISOString();
      const endIso = new Date(targetTime).toISOString();

      // Önce doğrudan veritabanından hedef 24 saate ait TÜM Düziçi haberlerini çek (hiçbir Düziçi haberi kaçmasın)
      let directDbDuzici = [];
      const pool = getDbPool();
      if (pool) {
        try {
          const res = await pool.query(
            `SELECT id, title, summary, image_url, images, created_at, source_url, source_name, category, video_url, verified, is_ai_generated, is_ai_optimized, full_text
             FROM news_items
             WHERE created_at BETWEEN $1 AND $2
               AND (
                 category ILIKE '%düziçi%' OR category ILIKE '%duzici%'
                 OR title ~* '\\m(düziçi|duzici|yarbaşı|yarbasi|ellek|atalan|böcekli|haruniye)\\M'
               )
               AND (category IS NULL OR category NOT ILIKE '%türkiye%')
             ORDER BY created_at DESC`,
            [startIso, endIso]
          );
          if (res.rows && res.rows.length > 0) {
            directDbDuzici = res.rows.map((row) => newsService.mapDbRowToItem(row));
          }
        } catch (dbErr) {
          console.warn('[ai-reporter] Direct DB Düziçi news query failed:', dbErr.message);
        }
      }

      const news = await newsService.getNews({ max: 300 });
      // Direct Düziçi kayıtlarını news ile birleştir (tekilleştirerek)
      const allCandidateNews = [...directDbDuzici];
      const seenIds = new Set(directDbDuzici.map((i) => i.id));
      for (const n of news || []) {
        if (!seenIds.has(n.id)) {
          allCandidateNews.push(n);
          seenIds.add(n.id);
        }
      }

      const excerptOf = (n, maxLen = 520) => {
        const raw = String(n.fullText || n.summary || '')
          .replace(/\s+/g, ' ')
          .trim();
        if (!raw) return '';
        return raw.length > maxLen ? `${raw.slice(0, maxLen)}…` : raw;
      };

      const isFoodOrRecipe = (title = '', summary = '') => {
        const text = `${title} ${summary}`.toLowerCase();
        return /\b(pasta|pastası|bisküvi|kek|börek|yemek|tarif|tarifi|kiş|baklava|limon|çorba|tatlı|püf noktaları)\b/i.test(text);
      };

      const isNonDuziciMicroIncident = (title = '', summary = '') => {
        const text = `${title} ${summary}`.toLowerCase();
        const hasIncident = /\b(kaza|asayiş|yangın|cinayet|yaralandı|çarpıştı|hırsızlık|bıçaklı|tutuklandı|devrildi)\b/i.test(text);
        if (!hasIncident) return false;
        if (newsService.isDuziciRelated(title, summary)) return false;
        // Osmaniye merkez veya diğer ilçelerin mahallelerindeki kazalar Düziçi bültenine GİREMEZ
        return /\b(osmaniye merkez|vatan mah|yedi ocak|fakıuşağı|raufbey|kadirli|bahçe|toprakkale|sumbas|hasanbeyli|cebelibereket)\b/i.test(text);
      };

      const scored = [];
      for (const n of allCandidateNews) {
        const id = String(n.id || '');
        if (id.startsWith('news-ai-reporter-')) continue;

        const pubTime = n.createdAt ? new Date(n.createdAt).getTime() : 0;
        if (Number.isFinite(pubTime) && pubTime > 0) {
          if (pubTime < startTime || pubTime > targetTime + 2 * 60 * 60 * 1000) {
            continue;
          }
        }

        const cat = normalizeTr(n.category || '');
        const src = normalizeTr(n.sourceName || '');

        // Ulusal / viral / teknoloji haberleri (Webtekno, TRT, BPT vb.) Düziçi yerel bültenine GİREMEZ
        if (cat.includes('turkiye') || cat.includes('gundem') || src.includes('webtekno') || src.includes('trt') || src.includes('bpt')) {
          continue;
        }

        if (newsService.isNationalNoise?.(n.title, n.summary)) continue;
        if (newsService.isNonDuziciRegionalFocus?.(n.title, `${n.summary || ''} ${n.fullText || ''}`)) {
          continue;
        }

        // Yemek tariflerini ve pasta gibi bültenle alakasız içerikleri tamamen ele
        if (isFoodOrRecipe(n.title, n.summary)) continue;

        // Osmaniye merkezdeki mahalle kazalarını Düziçi bültenine sokma
        if (isNonDuziciMicroIncident(n.title, n.summary)) continue;

        const isOwn = id.startsWith('news-custom-') || src.includes('hepsi');
        const isDuziciCat = cat.includes('duzici');
        // DİKKAT: Sabır Gazetesi il genelidir; yalnızca başlık/özet Düziçi ile ilgiliyse Düziçi kabul edilir
        const isDuzici =
          isDuziciCat ||
          isOwn ||
          newsService.isDuziciRelated(n.title, `${n.summary || ''} ${n.fullText || ''}`);
        const isOsmaniye =
          !isDuzici &&
          (cat.includes('osmaniye') ||
            newsService.isOsmaniyeRelated?.(n.title, `${n.summary || ''} ${n.fullText || ''}`));

        if (!isDuzici && !isOsmaniye) continue;

        scored.push({ n, rank: isDuzici ? 0 : 1 });
      }

      // Aynı olayı anlatan haberleri (farklı gazeteler) tek maddede topla
      const refs = {};
      const toBlock = (cluster, ref, label) => {
        const leadNews = cluster.lead.n;
        const sources = [...new Set(cluster.items.map((x) => x.n.sourceName || 'Kaynak'))];
        refs[ref] = {
          lead: leadNews,
          // Kapak kolajı için kümedeki haberlerin tamamı (görselleri farklı gazetelerden gelebilir)
          news: cluster.items.map((x) => x.n),
          items: cluster.items.map((x) => ({
            newsId: x.n.id,
            title: x.n.title,
            sourceName: x.n.sourceName || 'Kaynak',
            url: x.n.sourceUrl || null,
          })),
        };
        const extraTitles = cluster.items
          .slice(1)
          .map((x) => x.n.title)
          .filter((t) => t && t !== leadNews.title)
          .slice(0, 3);
        const excerpt = excerptOf(leadNews);
        return (
          `- [${ref}] [${label} | ${sources.join(', ')}] ${leadNews.title}${excerpt ? `: ${excerpt}` : ''}` +
          (extraTitles.length ? `\n  (Aynı olay, diğer başlıklar: ${extraTitles.join(' / ')})` : '')
        );
      };

      // Düziçi: limit yok (pencere + filtre sonrası hepsi). Osmaniye: kısa bağlam için en fazla 4 olay.
      const duziciClusters = clusterNews(scored.filter((x) => x.rank === 0));
      const osmaniyeClusters = clusterNews(scored.filter((x) => x.rank === 1)).slice(0, 4);
      const duziciPick = duziciClusters.map((c, i) => ({ text: toBlock(c, `H${i + 1}`, 'DÜZİÇİ') }));
      const osmaniyePick = osmaniyeClusters.map((c, i) => ({ text: toBlock(c, `O${i + 1}`, 'OSMANİYE GENELİ') }));
      snapshot.newsRefs = refs;
      snapshot.newsCount = duziciPick.length;
      snapshot.rawDuziciNewsCount = scored.filter((x) => x.rank === 0).length;
      snapshot.osmaniyeNewsCount = osmaniyePick.length;
      console.log(
        `[ai-reporter] News for AI: ${snapshot.rawDuziciNewsCount} Düziçi haberi -> ${duziciPick.length} olay + ${osmaniyePick.length} Osmaniye (pencere: ${snapshot.windowStartIso})`,
      );

      const newsBlocks = [];
      if (duziciPick.length > 0) {
        newsBlocks.push(`=== 1. DÜZİÇİ YEREL GELİŞMELERİ (MUTLAKA BÜLTENDE EKSİKSİZ VE DETAYLI İŞLENECEK): ===\n` + duziciPick.map((x) => x.text).join('\n'));
      } else {
        newsBlocks.push(`=== 1. DÜZİÇİ YEREL GELİŞMELERİ ===\n(Bugün kayıtlı özel Düziçi haberi sınırlı; olanları dürüstçe aktar.)`);
      }
      if (osmaniyePick.length > 0) {
        newsBlocks.push(`\n=== 2. OSMANİYE İL GENELİ BİLGİLENDİRME (YALNIZCA KISA ARKA PLAN BİLGİSİ - DÜZİÇİ İLE KARIŞTIRMA): ===\n` + osmaniyePick.map((x) => x.text).join('\n'));
      }

      snapshot.newsText = newsBlocks.join('\n');
      if (snapshot.newsCount > 0) snapshot.signals.push('news');
    } catch (err) {
      console.warn('[ai-reporter] News fetch failed:', err.message);
    }

    // 6. Events (today / next 3 days)
    try {
      const events = await eventService.getEvents();
      const start = new Date(`${targetDate}T00:00:00+03:00`).getTime();
      const end = start + 3 * 24 * 60 * 60 * 1000;
      const upcoming = (events || [])
        .filter((e) => {
          const t = new Date(e.date || e.startDate || 0).getTime();
          return Number.isFinite(t) && t >= start && t <= end;
        })
        .slice(0, 8);
      snapshot.eventCount = upcoming.length;
      snapshot.eventList = upcoming.map((e) => ({
        title: String(e.title || '').trim(),
        when: e.date ? String(e.date).slice(0, 16).replace('T', ' ') : '',
        venue: String(e.venue || e.location || '').trim(),
      }));
      if (upcoming.length > 0) {
        snapshot.eventsText = upcoming
          .map((e) => {
            const when = e.date ? String(e.date).slice(0, 16).replace('T', ' ') : '';
            return `- ${e.title}${when ? ` (${when})` : ''}${e.venue || e.location ? ` — ${e.venue || e.location}` : ''}`;
          })
          .join('\n');
        snapshot.signals.push('event');
      } else {
        snapshot.eventsText = 'Önümüzdeki 3 günde öne çıkan etkinlik kaydı yok.';
      }
    } catch (err) {
      console.warn('[ai-reporter] Events fetch failed:', err.message);
    }

    // 7. Duty pharmacy
    try {
      const pharmacies = await pharmacyService.getDutyPharmacies();
      const list = Array.isArray(pharmacies) ? pharmacies : [];
      const todayList = list
        .filter((p) => {
          const label = normalizeTr(p.dateLabel || p.day || '');
          return !label || label.includes('bugun') || label.includes('today');
        })
        .slice(0, 6);
      const pick = todayList.length > 0 ? todayList : list.slice(0, 6);
      snapshot.pharmacyCount = pick.length;
      snapshot.pharmacyList = pick.map((p) => ({
        name: String(p.name || p.title || '').trim(),
        address: String(p.address || '').trim(),
        phone: String(p.phone || '').trim(),
      }));
      if (pick.length > 0) {
        snapshot.pharmacyText = pick
          .map((p) => `- ${p.name || p.title}${p.address ? ` — ${p.address}` : ''}${p.phone ? ` (${p.phone})` : ''}`)
          .join('\n');
        snapshot.signals.push('pharmacy');
      } else {
        snapshot.pharmacyText = 'Nöbetçi eczane listesi alınamadı veya boş.';
      }
    } catch (err) {
      console.warn('[ai-reporter] Pharmacy fetch failed:', err.message);
    }

    // 8. Fuel
    try {
      const prices = await fuelService.getPrices();
      const items = (prices || []).slice(0, 6);
      snapshot.fuelList = items
        .filter((p) => Number.isFinite(Number(p.price)))
        .map((p) => ({ code: p.code || p.name, name: p.name || p.code, price: Number(p.price), unit: p.unit || 'TL/L' }));
      if (items.length > 0) {
        snapshot.fuelText = items
          .map((p) => `- ${p.name || p.code}: ${p.price} ${p.unit || 'TL/L'}`)
          .join('\n');
      } else {
        snapshot.fuelText = 'Akaryakıt fiyatı verisi yok.';
      }
    } catch (err) {
      console.warn('[ai-reporter] Fuel fetch failed:', err.message);
    }

    return snapshot;
  }

  scoreSnapshot(snapshot) {
    return (
      (snapshot.outageCount > 0 ? 2 : 0) +
      (snapshot.closureCount > 0 ? 2 : 0) +
      (snapshot.obituaryCount > 0 ? 1 : 0) +
      (snapshot.newsCount > 0 ? 2 : 0) +
      (snapshot.eventCount > 0 ? 1 : 0) +
      (snapshot.pharmacyCount > 0 ? 1 : 0) +
      (snapshot.weatherText ? 1 : 0)
    );
  }

  pickDominantTheme(snapshot, title = '', summary = '') {
    const blob = normalizeTr(`${title} ${summary} ${snapshot.signals.join(' ')}`);
    if (/yagmur|saganak|firtina|yagis/.test(blob) || snapshot.signals.includes('rain')) return 'rain';
    if (/sicak|kavurucu|sicaktan/.test(blob) || snapshot.signals.includes('hot')) return 'hot';
    if (/soguk|don|kar/.test(blob) || snapshot.signals.includes('cold')) return 'cold';
    if (/kesinti|elektrik|su kes|dogalgaz|doğalgaz/.test(blob) || snapshot.outageCount > 0) return 'outage';
    if (/yol|asfalt|kapali|calisma/.test(blob) || snapshot.closureCount > 0) return 'road';
    if (/etkinlik|konser|tiyatro|festival/.test(blob) || snapshot.eventCount > 0) return 'event';
    if (/eczane|nobetci/.test(blob) || snapshot.pharmacyCount > 0) return 'pharmacy';
    if (/vefat|taziye|rahmet/.test(blob) || snapshot.obituaryCount > 0) return 'memorial';
    if (this.scoreSnapshot(snapshot) <= 2) return 'calm';
    if (snapshot.newsCount > 0) return 'news';
    return 'city';
  }

  /**
   * Bülten sırasıyla (önce manşet, sonra hikâyeler; Düziçi önce, Osmaniye sonra)
   * haberleri toplayıp görsellerinden kolaj üretir.
   */
  async buildCoverCollage(out, refs, targetDate) {
    const order = [];
    const pushRef = (r) => {
      if (r && refs[r] && !order.includes(r)) order.push(r);
    };
    pushRef(out.leadRef);
    for (const s of out.stories || []) for (const r of s.refs || []) if (String(r).startsWith('H')) pushRef(r);
    for (const r of Object.keys(refs)) if (r.startsWith('H')) pushRef(r);
    for (const s of out.stories || []) for (const r of s.refs || []) pushRef(r);
    // Her olay tek kare: kümedeki tüm gazetelerin görselleri tek adayda birleşir
    const newsList = order.map((r) => {
      const { lead, news } = refs[r];
      const group = [lead, ...(news || []).filter((n) => n !== lead)];
      return { images: group.flatMap((n) => [n?.imageUrl, n?.image_url, ...(n?.images || [])]) };
    });
    const collage = await buildBulletinCollage(newsList, targetDate);
    if (collage) console.log(`[ai-reporter] Kapak kolajı: ${collage.count} görsel -> ${collage.url}`);
    return collage;
  }

  pickCoverImage(theme, seed = '') {
    return 'assets/images/ai_reporter_cover.jpg';
  }

  /** Bir önceki günün (veya daha eski) bülteninin yayın zamanı — haber penceresinin başlangıcı */
  async getPreviousReportTime(targetDate) {
    const dayStartIso = new Date(`${targetDate}T00:00:00+03:00`).toISOString();
    const pool = getDbPool();
    try {
      let createdAt = null;
      if (pool) {
        const res = await pool.query(
          `SELECT created_at FROM news_items
           WHERE id LIKE 'news-ai-reporter-%' AND created_at < $1
           ORDER BY created_at DESC LIMIT 1`,
          [dayStartIso],
        );
        createdAt = res.rows?.[0]?.created_at || null;
      } else {
        const db = requireSupabaseAdmin();
        const { data } = await db
          .from('news_items')
          .select('created_at')
          .like('id', 'news-ai-reporter-%')
          .lt('created_at', dayStartIso)
          .order('created_at', { ascending: false })
          .limit(1);
        createdAt = data?.[0]?.created_at || null;
      }
      const t = createdAt ? new Date(createdAt).getTime() : NaN;
      return Number.isFinite(t) ? t : undefined;
    } catch (err) {
      console.warn('[ai-reporter] previous report lookup failed:', err.message);
      return undefined;
    }
  }

  /** Son bültenler: devamlılık ve pazar haftalık özeti için */
  async getPreviousBriefings(targetDate, limit = 3) {
    try {
      const db = requireSupabaseAdmin();
      const { data, error } = await db
        .from('daily_news_briefings')
        .select('briefing_date, today_title, today_summary, highlights')
        .lt('briefing_date', targetDate)
        .order('briefing_date', { ascending: false })
        .limit(limit);
      if (error) throw new Error(error.message);
      return data || [];
    } catch (err) {
      console.warn('[ai-reporter] previous briefings lookup failed:', err.message);
      return [];
    }
  }

  /** Akaryakıt: yalnızca son bültenden bu yana değişen fiyatlar */
  computeFuelChanges(fuelList, previous) {
    const prevPrices = previous?.prices || {};
    const changes = [];
    for (const f of fuelList || []) {
      const old = Number(prevPrices[f.code]);
      if (!Number.isFinite(old) || !Number.isFinite(f.price)) continue;
      if (Math.abs(old - f.price) >= 0.01) {
        changes.push({ code: f.code, name: f.name, oldPrice: old, newPrice: f.price, unit: f.unit });
      }
    }
    return changes;
  }

  buildPrompts({ targetDate, dateLabel, snapshot, quietDay, previousBriefings = [], weekly = false, fuelChanges = [] }) {
    const newsCount = snapshot.newsCount || 0;
    const systemPrompt =
      'Sen Düziçi (Osmaniye) ilçesinin resmi ve güvenilir akşam bülteni baş editörüsün. ' +
      'Görevin: Son bültenden bu yana DÜZİÇİ ilçesinde ve beldelerinde (Yarbaşı, Ellek, Böcekli, Atalan) yaşanan tüm yerel gelişmeleri eksiksiz, net ve tarafsız gazeteci diliyle derlemek. ' +
      'KRİTİK KURALLAR:\n' +
      '1. KONUM AYRIMI: Osmaniye il merkezinde veya başka ilçelerde yaşanan olayları ASLA Düziçi\'ne mal etme. Osmaniye il genelini ilgilendiren maddeleri yalnızca osmaniyeNote alanında "Osmaniye genelinde..." diye kısaca yaz.\n' +
      '2. DÜZİÇİ EKSİKSİZ AKTARIMI: [H1], [H2]... ile işaretli HER olay en az bir story içinde refs olarak yer almalı. Bir olayı atlama.\n' +
      '3. UYDURMA YASAK: Yalnızca verilen metinlerde geçen isimleri, sayıları, saatleri, tarihleri ve kurumları kullan. Kaynakta olmayan kişi adı, rakam, saat veya iddia yazma; emin değilsen o ayrıntıyı hiç yazma. Yazdıkların otomatik olarak kaynakla karşılaştırılıyor.\n' +
      '4. ESKİ HABERİ YENİ GİBİ SUNMA: "ÖNCEKİ BÜLTENLER" yalnızca bağlamdır. Bugünkü bir olay önceki bir konunun devamıysa bunu belirt ("Dün duyurulan ... bugün tamamlandı" gibi); önceki bültenlerdeki olayları bugün olmuş gibi anlatma.\n' +
      'Yanıtını yalnızca geçerli JSON olarak ver.';

    const quietNote = quietDay
      ? `\nNot: Bugün veri skoru düşük (sakin gün). Kısa, ölçülü ve profesyonel yaz. Boşluğu uydurma haberle doldurma.\n`
      : '';

    const coverageRule =
      newsCount > 0
        ? `KAPSAM KURALI: Listede ${newsCount} ayrı DÜZİÇİ olayı var (aynı olayı anlatan farklı gazete haberleri tek maddede birleştirildi). Her olay için bir story yaz; çok küçük ve benzer iki olayı tek story'de iki ref ile birleştirebilirsin. En önemli olay ilk sırada olsun.`
        : `KAPSAM KURALI: Bugün kayıtlı Düziçi haberi yok. stories boş dizi olsun; intro'da sakin bir gün geçtiğini dürüstçe belirt.`;

    const prevText = previousBriefings.length
      ? previousBriefings
          .map((b) => {
            const hl = Array.isArray(b.highlights) ? b.highlights.slice(0, 4).join(' | ') : '';
            return `- ${b.briefing_date}: ${b.today_title}${hl ? ` — ${hl}` : ''}${weekly && b.today_summary ? `\n  Özet: ${b.today_summary}` : ''}`;
          })
          .join('\n')
      : 'Kayıt yok.';

    const fuelText = fuelChanges.length
      ? fuelChanges.map((f) => `- ${f.name}: ${f.oldPrice} → ${f.newPrice} ${f.unit}`).join('\n')
      : 'Son bültenden bu yana akaryakıt fiyatı değişmedi (bültende bahsetme).';

    const weeklyRule = weekly
      ? `HAFTALIK SAYI: Bugün pazar. weekSummary alanında "ÖNCEKİ BÜLTENLER" ve bugünün haberlerinden yola çıkarak haftanın 5-7 cümlelik derli toplu özetini yaz. title "Düziçi Haftalık Bülten: ..." biçiminde olsun.\n`
      : '';

    const userPrompt =
      `Tarih: ${dateLabel} (${targetDate})\n` +
      `Konum odağı: Düziçi, Osmaniye (önce ilçe, sonra gerekirse il)\n` +
      quietNote +
      `\n=== DÜZİÇİ / YEREL HABERLER (son bültenden bu yana — ${newsCount} Düziçi olayı + ${snapshot.osmaniyeNewsCount || 0} Osmaniye) ===\n${snapshot.newsText || 'Sınırlı'}\n\n` +
      `=== ELEKTRİK & SU KESİNTİLERİ (aktif + bugün tamamlanan) ===\n${snapshot.outagesText || 'Veri yok'}\n\n` +
      `=== YOL VE TRAFİK ===\n${snapshot.closuresText || 'Veri yok'}\n\n` +
      `=== HAVA (yarın odaklı) ===\n${snapshot.weatherText || 'Veri yok'}\n\n` +
      `=== ETKİNLİKLER ===\n${snapshot.eventsText || 'Veri yok'}\n\n` +
      `=== VEFAT İLANLARI ===\n${snapshot.obituariesText || 'Veri yok'}\n\n` +
      `=== AKARYAKIT DEĞİŞİMİ ===\n${fuelText}\n\n` +
      `=== ÖNCEKİ BÜLTENLER (yalnızca bağlam) ===\n${prevText}\n\n` +
      `${coverageRule}\n` +
      weeklyRule +
      `\nNOT: Kesinti, nöbetçi eczane, yol, etkinlik, vefat ve akaryakıt listeleri uygulamada veriden otomatik gösterilir; bunları stories içinde tekrar listeleme. ` +
      `Yalnızca ilçe genelini etkileyen büyük bir kesinti veya yol kapanması varsa bir story olarak işleyebilirsin.\n\n` +
      `YAZIM KURALLARI:\n` +
      `1. title: Net, bilgilendirici yerel manşet (max 90 karakter): "${weekly ? 'Düziçi Haftalık Bülten' : 'Düziçi Akşam Bülteni'}: [en önemli 2-3 konu, virgül ve "ve" ile]". Clickbait ve emoji yok.\n` +
      `2. summary: 2-3 cümle, max 220 karakter, tarafsız.\n` +
      `3. intro: Günün çerçevesini çizen 1-2 cümle.\n` +
      `4. stories: Her biri {"refs":["H1"],"headline":"max 60 karakter","body":"2-4 cümle, akıcı gazete dili"}. Markdown ve emoji yok.\n` +
      `5. osmaniyeNote: Osmaniye geneli maddeleri varsa 1-2 cümle; yoksa "".\n` +
      `6. weatherNote: Yarının havası 1-2 cümle + kısa pratik tavsiye (sıcaklıkları verilen sayılarla yaz).\n` +
      `7. weekSummary: ${weekly ? 'Haftanın 5-7 cümlelik özeti.' : 'Bu haftanın gelişmelerini toparlayan 2-4 cümle (önceki bültenler + bugün).'}\n` +
      `8. keyHighlights: 3-5 kısa madde (her biri max 85 karakter), en önemlisi önce. Bildirimde gösterilecek.\n` +
      `9. questionOfTheDay: Günün konusuyla ilgili tek, saygılı soru veya "".\n` +
      `10. leadRef: Günün en önemli olayının ref'i (ör. "H1") veya "".\n` +
      `11. themeHint: news|city|outage|rain|hot|cold|event|pharmacy|memorial|calm\n\n` +
      `JSON:\n` +
      `{"title":"...","summary":"...","intro":"...","stories":[{"refs":["H1"],"headline":"...","body":"..."}],"osmaniyeNote":"","weatherNote":"...","weekSummary":"...","keyHighlights":["...","...","..."],"questionOfTheDay":"","leadRef":"H1","themeHint":"news"}`;

    return { systemPrompt, userPrompt };
  }

  async generateWithRetry(prompts, attempts = 2) {
    let lastError = null;
    for (let i = 1; i <= attempts; i++) {
      try {
        return await aiClient.generateJson({
          ...prompts,
          preferredGeminiModels: REPORTER_GEMINI_MODELS,
          openaiModel: REPORTER_OPENAI_MODEL,
        });
      } catch (err) {
        lastError = err;
        console.warn(`[ai-reporter] AI attempt ${i}/${attempts} failed: ${err.message}`);
        if (i < attempts) {
          await new Promise((r) => setTimeout(r, 1500 * i));
        }
      }
    }
    throw lastError || new Error('AI üretimi başarısız');
  }

  /** Model çıktısını normalize eder */
  normalizeAiOutput(data) {
    const str = (v, max = 2000) => String(v || '').replace(/\*\*|__|#+\s/g, '').trim().slice(0, max);
    const stories = Array.isArray(data.stories)
      ? data.stories
          .map((st) => ({
            refs: Array.isArray(st?.refs) ? st.refs.map((r) => String(r).trim().toUpperCase()) : [],
            headline: str(st?.headline, 90),
            body: str(st?.body, 1500),
          }))
          .filter((st) => st.body)
      : [];
    return {
      title: str(data.title, 110),
      summary: str(data.summary, 250),
      intro: str(data.intro, 500),
      stories,
      osmaniyeNote: str(data.osmaniyeNote, 500),
      weatherNote: str(data.weatherNote, 400),
      weekSummary: str(data.weekSummary, 1500),
      keyHighlights: Array.isArray(data.keyHighlights)
        ? data.keyHighlights.map((x) => str(x, 120)).filter(Boolean).slice(0, 5)
        : [],
      questionOfTheDay: str(data.questionOfTheDay, 200),
      leadRef: String(data.leadRef || '').trim().toUpperCase(),
      themeHint: String(data.themeHint || '').trim().toLowerCase(),
    };
  }

  /** Kaynakta olmayan sayı/isim içeren tüm ifadeler */
  collectUngrounded(out, corpus) {
    const fields = [
      out.title,
      out.summary,
      out.intro,
      out.osmaniyeNote,
      out.weatherNote,
      out.weekSummary,
      out.questionOfTheDay,
      ...out.keyHighlights,
      ...out.stories.flatMap((s) => [s.headline, s.body]),
    ];
    return [...new Set(fields.flatMap((f) => findUngrounded(f || '', corpus)))];
  }

  /** İkinci denemede de kalan kaynaksız cümleleri çıkarır */
  scrubOutput(out, corpus) {
    const removed = [];
    const scrub = (text) => {
      const r = scrubUngrounded(text || '', corpus);
      removed.push(...r.removed);
      return r.text;
    };
    const titleProblems = findUngrounded(out.title, corpus);
    const cleaned = {
      ...out,
      summary: scrub(out.summary),
      intro: scrub(out.intro),
      osmaniyeNote: scrub(out.osmaniyeNote),
      weatherNote: scrub(out.weatherNote),
      weekSummary: scrub(out.weekSummary),
      questionOfTheDay: scrub(out.questionOfTheDay),
      keyHighlights: out.keyHighlights.filter((h) => {
        const p = findUngrounded(h, corpus);
        if (p.length) removed.push({ sentence: h, problems: p });
        return p.length === 0;
      }),
      stories: out.stories
        .map((s) => ({
          ...s,
          headline: findUngrounded(s.headline, corpus).length ? '' : s.headline,
          body: scrub(s.body),
        }))
        .filter((s) => s.body),
    };
    if (titleProblems.length) {
      removed.push({ sentence: out.title, problems: titleProblems });
      cleaned.title = '';
    }
    return { out: cleaned, removed };
  }

  async generateDailyReport({ force = false, publish = true } = {}) {
    const tr = turkeyDateParts();
    const targetDate = tr.date;
    const dateLabel = formatTrDateLabel(targetDate);
    const weekly = isSundayTr(targetDate);

    const todayHash = crypto.createHash('md5').update(`ai-reporter-${targetDate}`).digest('hex');
    const todayId = `news-ai-reporter-${todayHash}`;

    if (!force) {
      const alreadyReported = await this.checkAlreadyReportedToday(targetDate, todayId);
      if (alreadyReported) {
        console.log(`[ai-reporter] Daily report for ${targetDate} already exists. Skipping.`);
        this._lastCompletedDate = targetDate;
        await this.saveReporterStatus({
          lastReporterOk: true,
          lastReporterDate: targetDate,
          lastReporterError: null,
          lastReporterTitle: 'Bugünün raporu zaten yayınlı',
          lastReporterSkipped: true,
        });
        return null;
      }
    }

    if (!aiClient.isConfigured()) {
      await this.saveReporterStatus({
        lastReporterOk: false,
        lastReporterError: 'AI anahtarı yapılandırılmamış',
        lastReporterSkipped: false,
      });
      throw new Error('AI client is not configured.');
    }

    let settings = {};
    try {
      settings = (await fileService.readCityContent())?.aiNewsSettings || {};
    } catch (_) {}

    console.log(`[ai-reporter] Collecting enriched city snapshot for ${targetDate}...`);
    await this.saveReporterStatus({ lastReporterError: null, lastReporterSkipped: false });
    const [windowStartMs, previousBriefings] = await Promise.all([
      this.getPreviousReportTime(targetDate),
      this.getPreviousBriefings(targetDate, weekly ? 6 : 3),
    ]);
    const snapshot = await this.collectCitySnapshot(targetDate, { windowStartMs });
    const fuelChanges = this.computeFuelChanges(snapshot.fuelList, settings.lastReporterFuel);
    const score = this.scoreSnapshot(snapshot) + (fuelChanges.length ? 1 : 0);
    const quietDay = score <= 2;

    if (score === 0 && !force) {
      await this.saveReporterStatus({
        lastReporterOk: false,
        lastReporterError: 'Yetersiz veri — rapor atlandı',
        lastReporterScore: score,
        lastReporterSkipped: true,
      });
      console.warn('[ai-reporter] No usable city data; skipping publish.');
      return null;
    }

    const prompts = this.buildPrompts({
      targetDate,
      dateLabel,
      snapshot,
      quietDay,
      previousBriefings,
      weekly,
      fuelChanges,
    });
    const corpus = buildCorpus(`${prompts.systemPrompt}\n${prompts.userPrompt}\n${dateLabel}`);

    // 1. deneme → kaynaksız ifade varsa geri bildirimle 2. deneme → kalanları temizle
    let { data, model } = await this.generateWithRetry(prompts, 2);
    let out = this.normalizeAiOutput(data);
    let ungrounded = this.collectUngrounded(out, corpus);
    let groundingRetry = false;
    if (ungrounded.length) {
      console.warn(`[ai-reporter] Kaynakta olmayan ifadeler: ${ungrounded.join(' | ')} — yeniden üretiliyor`);
      groundingRetry = true;
      try {
        const retry = await this.generateWithRetry(
          {
            systemPrompt: prompts.systemPrompt,
            userPrompt:
              `${prompts.userPrompt}\n\nUYARI: Önceki denemende kaynak metinlerde OLMAYAN şu ifadeleri yazdın: ${ungrounded.join(' | ')}. ` +
              `Bunları ve kaynakta geçmeyen hiçbir sayı/isim/saat bilgisini kullanma.`,
          },
          1,
        );
        const retryOut = this.normalizeAiOutput(retry.data);
        const retryUngrounded = this.collectUngrounded(retryOut, corpus);
        if (retryUngrounded.length <= ungrounded.length && retryOut.stories.length >= Math.min(out.stories.length, 1)) {
          out = retryOut;
          model = retry.model;
          ungrounded = retryUngrounded;
        }
      } catch (err) {
        console.warn('[ai-reporter] grounding retry failed:', err.message);
      }
    }
    let removedSentences = [];
    if (ungrounded.length) {
      const scrubbed = this.scrubOutput(out, corpus);
      out = scrubbed.out;
      removedSentences = scrubbed.removed;
      console.warn(`[ai-reporter] ${removedSentences.length} kaynaksız cümle bültenden çıkarıldı`);
    }

    // Kapsam: modelin atladığı Düziçi olaylarını kaynağın kendi özetiyle ekle (uydurma riski yok)
    const refs = snapshot.newsRefs || {};
    const covered = new Set(out.stories.flatMap((s) => s.refs));
    for (const [ref, info] of Object.entries(refs)) {
      if (!ref.startsWith('H') || covered.has(ref)) continue;
      const raw = String(info.lead.summary || info.lead.fullText || '').replace(/\s+/g, ' ').trim();
      const body = raw.split(/(?<=[.!?])\s+/).slice(0, 2).join(' ').slice(0, 400);
      out.stories.push({ refs: [ref], headline: String(info.lead.title || '').slice(0, 90), body: body || info.lead.title });
    }

    const headlines = out.stories.map((s) => s.headline).filter(Boolean);
    const prefix = weekly ? 'Düziçi Haftalık Bülten' : 'Düziçi Akşam Bülteni';
    let title = out.title;
    if (!title) {
      const topics = headlines.slice(0, 3);
      title = topics.length
        ? `${prefix}: ${topics.length > 1 ? `${topics.slice(0, -1).join(', ')} ve ${topics[topics.length - 1]}` : topics[0]}`
        : `${prefix} — ${dateLabel}`;
    }
    title = title.slice(0, 110);
    const summary = (out.summary || out.intro || title).slice(0, 250);
    let keyHighlights = out.keyHighlights;
    if (!keyHighlights.length) keyHighlights = headlines.slice(0, 4);

    const leadNews = refs[out.leadRef]?.lead || refs.H1?.lead || null;
    const report = {
      version: 1,
      date: targetDate,
      weekly,
      title,
      summary,
      intro: out.intro,
      stories: out.stories.map((s) => {
        const seen = new Set();
        const sources = s.refs
          .flatMap((r) => refs[r]?.items || [])
          .filter((x) => (seen.has(x.newsId) ? false : seen.add(x.newsId)));
        return { headline: s.headline, body: s.body, sources };
      }),
      osmaniyeNote: out.osmaniyeNote,
      weekSummary: out.weekSummary,
      weather: { note: out.weatherNote, tomorrow: snapshot.weatherTomorrow },
      outages: snapshot.outageList,
      outagesKnown: snapshot.outagesKnown,
      pharmacies: snapshot.pharmacyList,
      roads: snapshot.roadList,
      obituaries: snapshot.obituaryList,
      events: snapshot.eventList,
      fuelChanges,
      highlights: keyHighlights,
      questionOfTheDay: out.questionOfTheDay,
      leadNewsId: leadNews?.id || null,
      windowStart: snapshot.windowStartIso || null,
      grounding: { retried: groundingRetry, removed: removedSentences.length },
    };
    const fullReportText = renderFullText(report);
    if (!fullReportText || fullReportText.length < 80) {
      throw new Error('AI metni çok kısa veya boş');
    }

    // Plus: açıksa ilk N haber + şehir rehberi herkese, kalanı abonelere
    const { publicReport, locked } = this.splitForPaywall(report, settings);
    const fullText = locked ? renderFullText(publicReport) : fullReportText;

    const theme = out.themeHint || this.pickDominantTheme(snapshot, title, summary);
    let imageUrl = this.pickCoverImage(theme, `${title}|${targetDate}`);
    // Kapak: bültene giren haberlerin kendi fotoğraflarından kolaj (yoksa sabit kapak)
    let collage = null;
    try {
      collage = await this.buildCoverCollage(out, refs, targetDate);
      if (collage?.url) imageUrl = collage.url;
    } catch (err) {
      console.warn('[ai-reporter] Kapak kolajı üretilemedi:', err.message);
    }
    const questionOfTheDay = out.questionOfTheDay;
    const fuelSnapshot = {
      date: targetDate,
      prices: Object.fromEntries((snapshot.fuelList || []).map((f) => [f.code, f.price])),
    };

    const newArticle = {
      id: force ? `news-ai-reporter-${todayHash}-${Date.now().toString(36)}` : todayId,
      title,
      summary,
      full_text: fullText,
      image_url: imageUrl,
      created_at: new Date().toISOString(),
      source_url: `https://forvibe.app/duzici-ai-reporter/${targetDate}`,
      source_name: 'Hepsi Düziçi',
      category: 'Düziçi',
      is_ai_generated: true,
      is_ai_optimized: false,
      verified: true,
      images: [imageUrl],
      fetched_at: new Date().toISOString(),
    };

    const draftPayload = {
      title,
      summary,
      fullText,
      imageUrl,
      theme,
      model,
      score,
      date: targetDate,
      questionOfTheDay,
      keyHighlights,
      report,
      collage: collage ? { count: collage.count, sources: collage.sources } : null,
    };

    if (!publish) {
      this._lastCompletedDate = targetDate;
      await this.saveReporterStatus({
        lastReporterOk: true,
        lastReporterDate: targetDate,
        lastReporterError: null,
        lastReporterTitle: title,
        lastReporterScore: score,
        lastReporterTheme: theme,
        lastReporterModel: model,
        lastReporterSkipped: false,
        lastReporterDraftOnly: true,
        lastReporterDraft: draftPayload,
        lastReporterGrounding: report.grounding,
      });
      return {
        draft: true,
        ...draftPayload,
        item: newArticle,
      };
    }

    // force + aynı gün: önceki id'yi upsert et (tek rapor/gün)
    if (force) {
      newArticle.id = todayId;
    }
    report.newsId = newArticle.id;
    publicReport.newsId = newArticle.id;

    const pool = getDbPool();
    let saved = newArticle;
    if (pool) {
      try {
        const sql = `
          INSERT INTO news_items (
            id, title, summary, full_text, image_url, images, created_at,
            source_url, source_name, category, verified, is_ai_generated, is_ai_optimized, fetched_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())
          ON CONFLICT (id) DO UPDATE SET
            title = EXCLUDED.title,
            summary = EXCLUDED.summary,
            full_text = EXCLUDED.full_text,
            image_url = EXCLUDED.image_url,
            images = EXCLUDED.images,
            category = EXCLUDED.category,
            verified = EXCLUDED.verified,
            is_ai_generated = EXCLUDED.is_ai_generated,
            is_ai_optimized = EXCLUDED.is_ai_optimized,
            fetched_at = NOW()
          RETURNING *
        `;
        const res = await pool.query(sql, [
          newArticle.id,
          newArticle.title,
          newArticle.summary,
          newArticle.full_text,
          newArticle.image_url,
          newArticle.images,
          newArticle.created_at,
          newArticle.source_url,
          newArticle.source_name,
          newArticle.category,
          newArticle.verified === true,
          newArticle.is_ai_generated === true,
          newArticle.is_ai_optimized === true,
        ]);
        if (res.rows.length > 0) {
          saved = res.rows[0];
        }
      } catch (pgErr) {
        console.error('[ai-reporter] PG upsert error:', pgErr.message);
      }
    } else {
      const db = requireSupabaseAdmin();
      const { data: dbSaved, error } = await db.from('news_items').upsert(newArticle).select('*').single();
      if (error) throw new Error(error.message);
      if (dbSaved) saved = dbSaved;
    }

    try {
      newsService.prependToCache(newsService.mapDbRowToItem(saved));
    } catch (_) {}

    // Ana sayfa günlük özet kartı da aynı bültenden beslenir (tek AI çağrısı, tutarlı içerik)
    await this.saveBriefingFromReport({
      targetDate,
      title,
      summary,
      report: publicReport,
      fullReport: report,
      fullText: fullReportText,
      model,
      sourceCount: snapshot.rawDuziciNewsCount || 0,
    });

    console.log(`[ai-reporter] Published: "${title}" theme=${theme} score=${score} model=${model}`);

    // Push: günde en fazla 1 kez; sakin günlerde (haber/kesinti yok) gönderilmez
    let pushSent = false;
    let pushSkippedQuiet = false;
    try {
      const cityCheck = await fileService.readCityContent();
      const pushAlreadySentToday = cityCheck?.aiNewsSettings?.lastReporterPushDate === targetDate;
      // Sakin gün = yeni Düziçi haberi, kesinti ve yol kapanması yok (eczane/hava her gün var)
      const quietPush =
        (snapshot.newsCount || 0) === 0 &&
        (snapshot.outageCount || 0) === 0 &&
        (snapshot.closureCount || 0) === 0 &&
        settings.reporterPushOnQuietDays !== true;
      if (pushAlreadySentToday) {
        console.log(`[ai-reporter] Push notification for ${targetDate} already sent today. Skipping FCM push.`);
      } else if (quietPush) {
        pushSkippedQuiet = true;
        console.log('[ai-reporter] Sakin gün — bildirim gönderilmedi.');
      } else {
        const fcmService = require('./fcmService');
        if (fcmService.isFcmConfigured()) {
          const push = this.buildPushPayload({ title, keyHighlights, weekly });
          await fcmService.sendToTopic('news_duzici', {
            ...push,
            collapseKey: `ai_reporter_${targetDate}`,
            data: { route: String(newArticle.id) },
          });
          pushSent = true;
          console.log(`[ai-reporter] FCM push sent successfully for ${targetDate}`);
        }
      }
    } catch (fcmErr) {
      console.error('[ai-reporter] FCM failed:', fcmErr.message);
    }

    this._lastCompletedDate = targetDate;
    await this.saveReporterStatus({
      lastReporterOk: true,
      lastReporterDate: targetDate,
      ...(pushSent ? { lastReporterPushDate: targetDate } : {}),
      lastReporterPushSkippedQuiet: pushSkippedQuiet,
      lastReporterError: null,
      lastReporterTitle: title,
      lastReporterScore: score,
      lastReporterTheme: theme,
      lastReporterModel: model,
      lastReporterSkipped: false,
      lastReporterDraftOnly: false,
      lastReporterGrounding: report.grounding,
      lastReporterFuel: fuelSnapshot,
      lastReporterDraft: {
        ...draftPayload,
        published: true,
        newsId: newArticle.id,
      },
    });

    return saved;
  }

  /** Bildirim: başlık = günün manşeti, gövde = ilk iki öne çıkan madde */
  buildPushPayload({ title, keyHighlights = [], weekly = false }) {
    const cut = (text, max) => {
      const t = String(text || '').trim();
      if (t.length <= max) return t;
      const slice = t.slice(0, max - 1);
      return `${slice.slice(0, slice.lastIndexOf(' ') > max * 0.6 ? slice.lastIndexOf(' ') : slice.length)}…`;
    };
    const topics = String(title).includes(':') ? String(title).split(':').slice(1).join(':').trim() : String(title);
    const pushTitle = `${weekly ? '🗓️ Haftalık Bülten' : '📰 Akşam Bülteni'}: ${cut(topics, 50)}`;
    const body = keyHighlights.length
      ? cut(keyHighlights.slice(0, 2).map((h) => `• ${h}`).join('\n'), 178)
      : cut(title, 178);
    return { title: pushTitle, body };
  }

  /**
   * Plus kilidi. Kamu hizmeti bilgileri (eczane, kesinti, yol, hava, vefat) hiçbir zaman
   * kilitlenmez; yalnızca ilk N haberden sonrası ve pazar haftalık özeti Plus'a ayrılır.
   */
  splitForPaywall(report, settings = {}) {
    if (settings.bulletinPaywallEnabled !== true) return { publicReport: report, locked: false };
    const freeCount = Math.max(1, Number(settings.bulletinFreeStoryCount) || 2);
    const lockedStories = Math.max(0, report.stories.length - freeCount);
    const lockWeekly = Boolean(report.weekly && report.weekSummary);
    if (!lockedStories && !lockWeekly) return { publicReport: report, locked: false };
    return {
      locked: true,
      publicReport: {
        ...report,
        stories: report.stories.slice(0, freeCount),
        weekSummary: lockWeekly ? '' : report.weekSummary,
        questionOfTheDay: report.questionOfTheDay,
        locked: {
          stories: lockedStories,
          weekly: lockWeekly,
          headlines: report.stories.slice(freeCount).map((s) => s.headline).filter(Boolean).slice(0, 6),
        },
      },
    };
  }

  async saveBriefingFromReport({ targetDate, title, summary, report, fullReport, fullText, model, sourceCount }) {
    // Tam rapor yalnızca servis rolünün okuyabildiği tabloya
    if (fullReport) {
      try {
        const db = requireSupabaseAdmin();
        const { error } = await db.from('daily_bulletin_full').upsert(
          { briefing_date: targetDate, report: fullReport, full_text: fullText || null, updated_at: new Date().toISOString() },
          { onConflict: 'briefing_date' },
        );
        if (error) throw new Error(error.message);
      } catch (err) {
        console.warn('[ai-reporter] full bulletin save failed:', err.message);
      }
    }
    const row = {
      briefing_date: targetDate,
      today_title: title.slice(0, 120),
      today_summary: summary,
      week_summary: report.weekSummary || '',  // haftalık sayıda kilitliyse boş
      highlights: report.highlights || [],
      source_news_count: sourceCount,
      model,
      generated_at: new Date().toISOString(),
      report,
    };
    try {
      const db = requireSupabaseAdmin();
      let { error } = await db.from('daily_news_briefings').upsert(row, { onConflict: 'briefing_date' });
      if (error && /report/i.test(error.message)) {
        // Migration henüz uygulanmadıysa sütunsuz kaydet
        console.warn('[ai-reporter] daily_news_briefings.report sütunu yok — migration uygulanmalı');
        const { report: _omit, ...withoutReport } = row;
        ({ error } = await db.from('daily_news_briefings').upsert(withoutReport, { onConflict: 'briefing_date' }));
      }
      if (error) throw new Error(error.message);
      try {
        require('./dailyBriefingService').invalidateCache();
      } catch (_) {}
    } catch (err) {
      console.warn('[ai-reporter] briefing save failed:', err.message);
    }
  }

  async generateIfDue() {
    const config = require('../config');
    let reporterEnabled = config.AI_NEWS.REPORTER_ENABLED !== false;
    let requireApproval = false;
    let cityContent = null;
    try {
      cityContent = await fileService.readCityContent();
      if (cityContent?.aiNewsSettings?.reporterEnabled !== undefined) {
        reporterEnabled = cityContent.aiNewsSettings.reporterEnabled === true;
      }
      requireApproval = cityContent?.aiNewsSettings?.reporterRequireApproval === true;
    } catch (_) {}

    if (!reporterEnabled) return null;

    const tr = turkeyDateParts();
    if (tr.hour < config.AI_NEWS.REPORTER_HOUR_TR) return null;

    // Eğer bugün zaten başarıyla tamamlandıysa doğrudan atla
    if (
      this._lastCompletedDate === tr.date ||
      (cityContent?.aiNewsSettings?.lastReporterDate === tr.date && cityContent?.aiNewsSettings?.lastReporterOk === true)
    ) {
      return null;
    }

    const todayHash = crypto.createHash('md5').update(`ai-reporter-${tr.date}`).digest('hex');
    const todayId = `news-ai-reporter-${todayHash}`;
    const alreadyExists = await this.checkAlreadyReportedToday(tr.date, todayId);
    if (alreadyExists) {
      this._lastCompletedDate = tr.date;
      return null;
    }

    if (this._generating) return null;
    this._generating = true;

    try {
      const result = await this.generateDailyReport({
        force: false,
        publish: !requireApproval,
      });
      if (result) {
        this._lastCompletedDate = tr.date;
      }
      return result;
    } catch (err) {
      console.error('[ai-reporter] Automatic report generation failed:', err.message);
      await this.saveReporterStatus({
        lastReporterOk: false,
        lastReporterError: String(err.message || 'Bilinmeyen hata').slice(0, 240),
        lastReporterSkipped: false,
      });
      return null;
    } finally {
      this._generating = false;
    }
  }
}

module.exports = new AiReporterService();
