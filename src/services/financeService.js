const { fetchWithTimeout } = require('../utils/helpers');

/**
 * Finansal kotasyon servisi.
 * - USD/TRY ve EUR/TRY: Frankfurter API (open.er-api fallback) ile gercek kur cekilir.
 * - Gram altin, gumus ve 22 ayar: Truncgil finans JSON'u (v4, eski format yedek).
 * - Duzici kuyumcu fiyatlari: 22 ayar bilezik fiyati x Duzici Kuyumcular Birligi
 *   katsayisi, 50 TL'ye yuvarlanir (tahmini). Katsayilar DUZICI_GOLD_FACTORS
 *   ortam degiskeniyle (JSON) degistirilebilir.
 * Cache TTL: 15 dakika.
 */

const TRUNCGIL_V4_URL = 'https://finans.truncgil.com/v4/today.json';
const TRUNCGIL_LEGACY_URL = 'https://finans.truncgil.com/today.json';

/**
 * Duzici Kuyumcular Birligi ekranindan kalibre edilen katsayilar.
 * Taban: 22 ayar bilezik (Harem/Truncgil "YIA"); satis -> satis, alis -> alis.
 * Kalibrasyon: 04.12.2026 birlik ekrani (16:35) / Harem 22 ayar (17:11).
 */
const DEFAULT_DUZICI_FACTORS = [
  { code: 'DZ_22AYAR', name: '22 Ayar Altın (gr)', sell: 1.00147, buy: 0.98482 },
  { code: 'DZ_CEYREK', name: 'Çeyrek Altın', sell: 1.72903, buy: 1.74783 },
  { code: 'DZ_YARIM', name: 'Yarım Altın', sell: 3.45806, buy: 3.49567 },
  { code: 'DZ_CUMHURIYET', name: 'Cumhuriyet Altını', sell: 6.91613, buy: 6.99133 },
];

function loadDuziciFactors() {
  const raw = String(process.env.DUZICI_GOLD_FACTORS || '').trim();
  if (!raw) return DEFAULT_DUZICI_FACTORS;
  try {
    const parsed = JSON.parse(raw);
    const valid = Array.isArray(parsed)
      ? parsed.filter(
          (f) =>
            f && typeof f.code === 'string' && typeof f.name === 'string' &&
            Number(f.sell) > 0 && Number(f.buy) > 0,
        )
      : [];
    if (valid.length > 0) return valid.map((f) => ({ ...f, sell: Number(f.sell), buy: Number(f.buy) }));
  } catch (_) {}
  console.warn('[finance] DUZICI_GOLD_FACTORS gecersiz, varsayilan katsayilar kullaniliyor.');
  return DEFAULT_DUZICI_FACTORS;
}

/** "6.079,89" / "%-0,70" / 6079.89 -> sayi. */
function parseTrNumber(v) {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return NaN;
  const clean = v.replace('%', '').replace(/\./g, '').replace(',', '.').trim();
  return Number(clean);
}

function roundTo(value, step) {
  return Math.round(value / step) * step;
}
class FinanceService {
  constructor() {
    this.cache = { fetchedAt: 0, items: [], duzici: [] };
    this.TTL_MS = 1000 * 60 * 15;
    this.FETCH_OPTIONS = {
      headers: {
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123 Safari/537.36',
      },
    };
  }

  // Frankfurter destekli kur cekimi: 1 USD/EUR -> TRY.
  async fetchFxRates() {
    try {
      const res = await fetchWithTimeout('https://api.frankfurter.app/latest?from=USD&to=TRY,EUR', this.FETCH_OPTIONS);
      if (!res.ok) throw new Error('frankfurter status ' + res.status);
      const data = await res.json();
      const usdTry = Number(data?.rates?.TRY);
      const eurUsd = 1 / Number(data?.rates?.EUR);
      const eurTry = usdTry * eurUsd;
      if (Number.isFinite(usdTry) && Number.isFinite(eurTry)) {
        return { usdTry, eurTry };
      }
    } catch (_) {}
    // Fallback: open.er-api.com.
    try {
      const res = await fetchWithTimeout('https://open.er-api.com/v6/latest/USD', this.FETCH_OPTIONS);
      if (!res.ok) throw new Error('er-api status ' + res.status);
      const data = await res.json();
      const usdTry = Number(data?.rates?.TRY);
      const eurUsd = Number(data?.rates?.EUR);
      const eurTry = usdTry / eurUsd;
      if (Number.isFinite(usdTry) && Number.isFinite(eurTry)) {
        return { usdTry, eurTry };
      }
    } catch (_) {}
    // Son care: realistik 2026 mock degerleri.
    return { usdTry: 39.85, eurTry: 43.10 };
  }

  /**
   * Truncgil'den gram altin, gumus ve 22 ayar bilezik alis/satis.
   * Basarisizsa null doner.
   */
  async fetchGoldQuotes() {
    try {
      const res = await fetchWithTimeout(TRUNCGIL_V4_URL, this.FETCH_OPTIONS, 8000);
      if (!res.ok) throw new Error('truncgil v4 status ' + res.status);
      const d = await res.json();
      const pick = (k) => ({
        buy: parseTrNumber(d?.[k]?.Buying),
        sell: parseTrNumber(d?.[k]?.Selling),
        change: parseTrNumber(d?.[k]?.Change),
      });
      const out = { gram: pick('GRA'), silver: pick('GUMUS'), ayar22: pick('YIA'), updatedAt: d?.Update_Date };
      if (this.validGold(out)) return out;
    } catch (_) {}
    try {
      const res = await fetchWithTimeout(TRUNCGIL_LEGACY_URL, this.FETCH_OPTIONS, 8000);
      if (!res.ok) throw new Error('truncgil legacy status ' + res.status);
      const d = await res.json();
      const pick = (k) => ({
        buy: parseTrNumber(d?.[k]?.['Alış']),
        sell: parseTrNumber(d?.[k]?.['Satış']),
        change: parseTrNumber(d?.[k]?.['Değişim']),
      });
      const out = {
        gram: pick('gram-altin'),
        silver: pick('gumus'),
        ayar22: pick('22-ayar-bilezik'),
        updatedAt: d?.Update_Date,
      };
      if (this.validGold(out)) return out;
    } catch (_) {}
    return null;
  }

  validGold(g) {
    const ok = (q) => Number.isFinite(q.buy) && Number.isFinite(q.sell) && q.buy > 0 && q.sell > 0;
    // 22 ayar alis < satis ve gram altinin makul bir orani olmali (bozuk veri korumasi).
    if (!ok(g.gram) || !ok(g.ayar22)) return false;
    if (g.ayar22.buy > g.ayar22.sell) return false;
    const ratio = g.ayar22.sell / g.gram.sell;
    return ratio > 0.85 && ratio < 1.05;
  }

  /** 22 ayar bilezik fiyatindan Duzici kuyumcu fiyatlarini hesaplar. */
  buildDuziciItems(ayar22, factors = loadDuziciFactors()) {
    if (!ayar22 || !(ayar22.sell > 0) || !(ayar22.buy > 0)) return [];
    return factors.map((f) => {
      const sell = roundTo(ayar22.sell * f.sell, 50);
      const buy = roundTo(ayar22.buy * f.buy, 50);
      return {
        code: f.code,
        name: f.name,
        value: sell,
        buy,
        sell,
        changePercent: Number.isFinite(ayar22.change) ? Number(ayar22.change.toFixed(2)) : 0,
        unit: 'TRY',
        group: 'duzici',
      };
    });
  }

  // Gunluk degisim simdilik deterministik mock (gunluk RNG yerine sabit kucuk rakamlar).
  randomChange(seedKey) {
    const day = new Date().toISOString().slice(0, 10);
    let h = 0;
    const s = day + ':' + seedKey;
    for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    // -1.5% ... +1.5% arasinda
    const v = ((h % 31) - 15) / 10;
    return Number(v.toFixed(2));
  }

  async getQuotes({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && now - this.cache.fetchedAt < this.TTL_MS && this.cache.items.length > 0) {
      return this.cache.items;
    }
    const [fx, gold] = await Promise.all([this.fetchFxRates(), this.fetchGoldQuotes()]);

    // Gold/silver: Truncgil basarisizsa onceki cache'teki degerleri koru.
    const prev = (code) => this.cache.items.find((i) => i.code === code);
    const goldItem = gold
      ? {
          code: 'GOLD',
          name: 'Gram Altın',
          value: Number(gold.gram.sell.toFixed(2)),
          changePercent: Number.isFinite(gold.gram.change) ? Number(gold.gram.change.toFixed(2)) : 0,
          unit: 'TRY',
        }
      : prev('GOLD');
    const silverItem =
      gold && Number(gold.silver.sell) > 0
        ? {
            code: 'SILVER',
            name: 'Gram Gümüş',
            value: Number(gold.silver.sell.toFixed(2)),
            changePercent: Number.isFinite(gold.silver.change) ? Number(gold.silver.change.toFixed(2)) : 0,
            unit: 'TRY',
          }
        : prev('SILVER');

    const items = [
      {
        code: 'USD',
        name: 'Dolar',
        value: Number(fx.usdTry.toFixed(2)),
        changePercent: this.randomChange('USD'),
        unit: 'TRY',
      },
      {
        code: 'EUR',
        name: 'Euro',
        value: Number(fx.eurTry.toFixed(2)),
        changePercent: this.randomChange('EUR'),
        unit: 'TRY',
      },
    ];
    if (goldItem) items.push(goldItem);
    if (silverItem) items.push(silverItem);

    const duzici = gold
      ? this.buildDuziciItems(gold.ayar22)
      : this.cache.duzici || [];

    this.cache = { fetchedAt: now, items, duzici };
    return items;
  }
}

module.exports = new FinanceService();
module.exports.FinanceService = FinanceService;
module.exports.parseTrNumber = parseTrNumber;
module.exports.DEFAULT_DUZICI_FACTORS = DEFAULT_DUZICI_FACTORS;
