const supabase = require('../utils/supabaseClient');
const { requireSupabaseAdmin } = require('../utils/supabaseAdmin');
const newsService = require('./newsService');
const aiClient = require('./aiClient');
const { normalizeForCompare } = require('../utils/helpers');

const SCHEDULE_HOUR_TR = Number(process.env.DAILY_BRIEFING_HOUR_TR || 19);
const TZ = 'Europe/Istanbul';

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

function turkeyCalendarDayKey(date) {
  return turkeyDateParts(new Date(date)).date;
}

function calendarDaysBetween(olderKey, newerKey) {
  const older = new Date(`${olderKey}T12:00:00Z`).getTime();
  const newer = new Date(`${newerKey}T12:00:00Z`).getTime();
  return Math.round((newer - older) / (24 * 60 * 60 * 1000));
}

function needsEveningRegeneration(existing, tr) {
  if (!existing) return true;
  if (existing.briefing_date !== tr.date) return false;

  const genTr = turkeyDateParts(new Date(existing.generated_at));
  if (genTr.date < tr.date) return true;
  if (genTr.date === tr.date && genTr.hour < SCHEDULE_HOUR_TR && tr.hour >= SCHEDULE_HOUR_TR) {
    return true;
  }
  return false;
}

function isDuziciNews(item) {
  if (!item) return false;
  const id = String(item.id || '');
  if (id.startsWith('news-ai-reporter-')) return false;
  const category = String(item.category || '').toLowerCase();
  if (category.includes('duzici') || category.includes('düziçi')) return true;
  const src = String(item.sourceName || '').toLowerCase();
  if (src.includes('duzici') || src.includes('düziçi') || src.includes('sabir') || src.includes('hasret') || src.includes('hepsi')) return true;
  if (id.startsWith('news-custom-')) return true;
  const text = normalizeForCompare(`${item.title || ''} ${item.summary || ''} ${item.fullText || ''}`);
  return /duzici|d[uü]zi[cç]i|yarbasi|yarba[sş]i|ellek|atalan|duldul|d[uü]ld[uü]l|bocekli|b[oö]cekli|uzunban|irfanl|haruniye|ku[sş][cç]u|bostanlar|[uü]z[uü]ml[uü]|cesmeli|[cç]e[sş]meli|g[oö]kd[uü]z[uü]|karaca[oö]ren|a[gğ]izhan|bo[gğ]azi[cç]i|cumhuriyet|h[uü]rriyet|kurtulu[sş]|karl[iı]k|[cç]ami[cç]i|alibozlu|bay[iı]nd[iı]rl[iı]|[cç]er[cç]io[gğ]lu|g[uü]m[uü][sş]|yenifarsak|p[iı]narba[sş][iı]|ye[sş]ilyurt|ye[sş]ildere|[cç]itli|deveboynu|g[oö]k[cç]ay[iı]r|olukba[sş][iı]|yazlamaz[iı]|selverler|karaguz|karagedik|parsge[cç]it|i[sş]tiklal|[cç]iftlik|pe[cç]enek|kara[cç]arl[iı]/.test(text);
}

function formatNewsLine(item, index) {
  const when = item.createdAt ? new Date(item.createdAt).toISOString().slice(0, 16) : '';
  const summary = String(item.summary || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  return `${index + 1}. [${when}] ${item.title}${summary ? ` — ${summary}` : ''} (${item.sourceName || 'kaynak'})`;
}

class DailyBriefingService {
  constructor() {
    this._generating = false;
    this._lastAttemptDate = null;
    this._readCache = { trDate: null, row: null };
  }

  invalidateCache() {
    this._readCache = { trDate: null, row: null };
  }

  /**
   * Akşam bülteni (AI muhabir) yayınlandığında bu tabloya kendi özetini yazar.
   * Muhabir otomatik yayın modundaysa ayrı AI çağrısı yapılmaz; yalnızca muhabir
   * saatinden 2 saat sonra hâlâ bugünün kaydı yoksa yedek olarak üretilir.
   */
  async _reporterOwnsBriefing() {
    try {
      const config = require('../config');
      let enabled = config.AI_NEWS.REPORTER_ENABLED !== false;
      let requireApproval = false;
      const fileService = require('./fileService');
      const city = await fileService.readCityContent();
      if (city?.aiNewsSettings?.reporterEnabled !== undefined) {
        enabled = city.aiNewsSettings.reporterEnabled === true;
      }
      requireApproval = city?.aiNewsSettings?.reporterRequireApproval === true;
      return { owns: enabled && !requireApproval, reporterHour: config.AI_NEWS.REPORTER_HOUR_TR };
    } catch (_) {
      return { owns: false, reporterHour: 20 };
    }
  }

  _setReadCache(row) {
    this._readCache = { trDate: turkeyDateParts().date, row: row || null };
  }

  async getLatestBriefing() {
    const tr = turkeyDateParts();
    if (
      this._readCache.trDate === tr.date &&
      this._readCache.row &&
      !needsEveningRegeneration(this._readCache.row, tr)
    ) {
      return this._readCache.row;
    }

    const db = requireSupabaseAdmin();
    const { data, error } = await db
      .from('daily_news_briefings')
      .select('*')
      .order('briefing_date', { ascending: false })
      .limit(1);

    if (error) throw new Error(error.message);
    const row = data?.[0] || null;
    this._setReadCache(row);
    return row;
  }

  async getBriefingByDate(briefingDate) {
    const tr = turkeyDateParts();
    if (
      this._readCache.trDate === tr.date &&
      this._readCache.row?.briefing_date === briefingDate &&
      !needsEveningRegeneration(this._readCache.row, tr)
    ) {
      return this._readCache.row;
    }

    const db = requireSupabaseAdmin();
    const { data, error } = await db
      .from('daily_news_briefings')
      .select('*')
      .eq('briefing_date', briefingDate)
      .maybeSingle();

    if (error) throw new Error(error.message);
    const row = data || null;
    if (row && briefingDate === tr.date) {
      this._setReadCache(row);
    }
    return row;
  }

  async collectDuziciNews({ forceRefresh = false, briefingDate } = {}) {
    let items = [];
    try {
      items = await newsService.getNews({ forceRefresh, max: 200 });
    } catch (_) {
      const { data } = await supabase
        .from('news_items')
        .select('id, title, summary, created_at, source_name, category')
        .order('created_at', { ascending: false })
        .limit(200);
      items = (data || []).map((row) => ({
        title: row.title,
        summary: row.summary,
        createdAt: row.created_at,
        sourceName: row.source_name,
        category: row.category,
      }));
    }

    const duzici = items.filter(isDuziciNews);
    const tr = turkeyDateParts();
    const todayKey = briefingDate || tr.date;

    const todayNews = duzici.filter((item) => {
      if (!item.createdAt) return false;
      return turkeyCalendarDayKey(item.createdAt) === todayKey;
    });

    const weekNews = duzici.filter((item) => {
      if (!item.createdAt) return false;
      const itemKey = turkeyCalendarDayKey(item.createdAt);
      const diff = calendarDaysBetween(itemKey, todayKey);
      return diff > 0 && diff <= 6;
    });

    return { todayNews, weekNews };
  }

  buildPrompt({ briefingDate, todayNews, weekNews, weatherInfoText }) {
    const todayLines = todayNews.slice(0, 40).map(formatNewsLine).join('\n');
    const weekLines = weekNews.slice(0, 80).map(formatNewsLine).join('\n');

    return `Tarih: ${briefingDate}
Konum: Düziçi / Osmaniye

${weatherInfoText ? `${weatherInfoText}\n\n` : ''}BUGÜNÜN HABERLERİ (${todayNews.length} kayıt):
${todayLines || '(bugün Düziçi ile ilgili yeni kayıtlı haber yok - sakin gün)'}

BU HAFTANIN DİĞER HABERLERİ (${weekNews.length} kayıt):
${weekLines || '(bu hafta Düziçi ile ilgili kayıtlı haber yok)'}

GÖREV TALİMATLARI:
1. Haber özetlerini doğrudan ve akıcı bir anlatımla yaz. Cümleler birbirine mantıklı bir şekilde bağlansın.
2. KRİTİK GÜNCELLİK KURALI: today_title ve today_summary için YALNIZCA "BUGÜNÜN HABERLERİ" listesindeki olayları baz al. Eğer "BUGÜNÜN HABERLERİ" listesinde haber yoksa veya yetersizse, ASLA geçmiş günlerin haberlerini (eski yol talepleri, geçmiş şikayetler veya eski etkinlikler) bugün yaşanmış gibi anlatma! Bu durumda ilçede sakin bir gün geçtiğini belirt, hava durumuna, yarınki hava tahminine ve nöbetçi eczanelere odaklan.
3. today_title: Bugünün en önemli olayını yansıtan, merak uyandırıcı, profesyonel bir gazete manşeti başlığı (en fazla 70 karakter). Bugün özel bir haber yoksa yarının hava durumu veya ilçe gündemine uygun sıcak bir başlık yaz.
4. today_summary: Bugünün gelişmelerini özetleyen samimi, net ve bilgi dolu 2-4 cümle. today_summary içinde hava durumunu "bugün" diye değil "yarın" diye anlat (bu özet akşam yayınlanır). Yarınki sıcaklık/yağışa göre kısa pratik tavsiye ver (giyim, şemsiye, bol sıvı vb.).
5. week_summary: Haftalık gelişmeleri toparlayan, olaylar arası bağlantı kuran 3-5 cümle (burada haftanın genel olaylarından bahsedebilirsin ancak "bugün oldu" şeklinde sunma).
6. highlights: Öne çıkan en önemli 3 farklı somut gelişmeyi özetleyen kısa cümleler dizisi (her biri en fazla 85 karakter). Bullet listesinde jenerik ifadeler kullanma, net bilgi ver.
7. Değerlerin hiçbirinde markdown biçimlendirmesi (kalın yazı, eğik yazı vb.) veya HTML kullanma.

JSON FORMATI:
{
  "today_title": "...",
  "today_summary": "...",
  "week_summary": "...",
  "highlights": [
    "...",
    "...",
    "..."
  ]
}`;
  }

  async generateBriefing({ force = false, briefingDate } = {}) {
    const tr = turkeyDateParts();
    const targetDate = briefingDate || tr.date;

    if (!force) {
      const existing = await this.getBriefingByDate(targetDate);
      if (existing) return existing;
    }

    if (!aiClient.isConfigured()) {
      throw new Error('AI anahtarı yapılandırılmamış (GEMINI_API_KEY veya OPENAI_API_KEY)');
    }

    const { todayNews, weekNews } = await this.collectDuziciNews({
      forceRefresh: force,
      briefingDate: targetDate,
    });

    let weatherInfoText = '';
    try {
      const weatherService = require('./weatherService');
      const weather = await weatherService.getWeather();
      if (weather && weather.current) {
        const forecast = weather.forecast || [];
        // Akşam bülteni: "bugün" yerine yarın + sonraki günler
        const tomorrow = forecast[1] || forecast[0];
        const dayAfter = forecast[2];
        const tonightHint =
          `Şu an (akşam referansı): ${weather.current.temp}°C, hissedilen ${weather.current.feelsLike}°C, ${weather.current.condition?.text || ''}.`;
        const tomorrowLine = tomorrow
          ? `YARIN (${tomorrow.date}): En yüksek ${tomorrow.maxTemp}°C / en düşük ${tomorrow.minTemp}°C — ${tomorrow.condition?.text || ''}`
          : 'Yarın için tahmin yok.';
        const dayAfterLine = dayAfter
          ? `Öbür gün (${dayAfter.date}): En yüksek ${dayAfter.maxTemp}°C / en düşük ${dayAfter.minTemp}°C — ${dayAfter.condition?.text || ''}`
          : '';
        weatherInfoText =
          `HAVA (AKŞAM BÜLTENİ — YARINA ODAKLI):\n${tonightHint}\n${tomorrowLine}\n${dayAfterLine}`.trim();
      }
    } catch (err) {
      console.warn('[daily-briefing] Weather info fetch failed for prompt:', err.message);
    }

    const systemPrompt =
      'Sen Düziçi ve Osmaniye bölgesinde yayın yapan, son derece profesyonel, samimi ve güvenilir bir yerel haber baş editörüsün. ' +
      'Görevin, günlük haberleri analiz ederek Düziçi halkına anlaşılır, akıcı ve ilgi çekici özetler hazırlamaktır. ' +
      'Sadece verilen haber kaynaklarına dayanmalı, asla bilgi uydurmamalı, spekülasyon veya kişisel yorum eklememelisin. ' +
      'Yanıtın yalnızca geçerli bir JSON objesi olmalıdır.';

    const userPrompt = this.buildPrompt({
      briefingDate: targetDate,
      todayNews,
      weekNews,
      weatherInfoText,
    });

    const { data, model } = await aiClient.generateJson({ systemPrompt, userPrompt });

    const row = {
      briefing_date: targetDate,
      today_title: String(data.today_title || 'Düziçi gün özeti').slice(0, 120),
      today_summary: String(data.today_summary || '').trim(),
      week_summary: String(data.week_summary || '').trim(),
      highlights: Array.isArray(data.highlights)
        ? data.highlights.map((h) => String(h).trim()).filter(Boolean).slice(0, 6)
        : [],
      source_news_count: todayNews.length,
      model,
      generated_at: new Date().toISOString(),
    };

    const db = requireSupabaseAdmin();
    const { data: saved, error } = await db
      .from('daily_news_briefings')
      .upsert(row, { onConflict: 'briefing_date' })
      .select('*')
      .single();

    if (error) throw new Error(error.message);
    console.log(`[daily-briefing] ${targetDate} özeti kaydedildi (${todayNews.length} bugünkü haber, model: ${model})`);
    this._setReadCache(saved);
    return saved;
  }

  async generateIfDue({ force = false } = {}) {
    const tr = turkeyDateParts();

    if (!force) {
      if (tr.hour < SCHEDULE_HOUR_TR) return null;

      const { owns, reporterHour } = await this._reporterOwnsBriefing();
      if (owns) {
        // Bülten bu kaydı yazar; yalnızca bülten gecikirse/başarısız olursa yedek üret
        if (tr.hour < reporterHour + 2) return null;
        const existingToday = await this.getBriefingByDate(tr.date);
        if (existingToday) return existingToday;
      }

      const existing = await this.getBriefingByDate(tr.date);
      if (existing && !needsEveningRegeneration(existing, tr)) {
        return existing;
      }
    }

    if (this._generating) return null;
    this._generating = true;

    try {
      this._readCache = { trDate: null, row: null };
      return await this.generateBriefing({ force: true, briefingDate: tr.date });
    } finally {
      this._generating = false;
    }
  }
}

module.exports = new DailyBriefingService();
