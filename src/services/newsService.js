const cheerio = require('cheerio');
const { isBlockedUrl, isBlockedNewsItem, isBlockedSource } = require('../utils/blockedPublishers');
const config = require('../config');
const fileService = require('./fileService');
const {
  getTagValue,
  stripHtml,
  extractImageUrlFromHtml,
  extractOgImageFromHtml,
  decodeXmlEntities,
  normalizeText,
  normalizeForCompare,
  truncateNewsExcerpt,
  areNewsTitlesDuplicate,
  fetchWithTimeout,
  fetchPage,
  buildBrowserHeaders,
} = require('../utils/helpers');

const { getDbPool } = require('../utils/dbPool');

/** Uzun döngülerde diğer isteklerin (ör. /health) çalışabilmesi için sıra verir. */
const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

class NewsService {
  constructor() {
    this.cache = {
      fetchedAt: 0,
      items: [],
    };
    this.RSS_ACCEPT =
      'application/rss+xml, application/xml, text/xml, application/atom+xml, */*;q=0.8';
    this.RSS_TIMEOUT_MS = 20000;
    this.ARTICLE_TIMEOUT_MS = 25000;
    this.SLOW_HOST_TIMEOUT_MS = 30000;
    this._currentRefreshPromise = null;
    // Yayıncı/AI haberleri için bellek önbelleği. Her /news isteğinde veritabanından
    // tam metinli 30 haber çekmek Supabase veri çıkışı (egress) kotasını tüketiyordu.
    this._publisherCache = { at: 0, limit: 0, items: [] };
    this._publisherInflight = null;
    this.PUBLISHER_CACHE_MS = 5 * 60 * 1000;
    this.LOCAL_KEEP_DAYS = 7;
    this._localNewsLoaded = false;
  }

  /** Yeni haber eklendiğinde/silindiğinde yayıncı önbelleğini boşaltır. */
  invalidatePublisherCache() {
    this._publisherCache = { at: 0, limit: 0, items: [] };
  }

  getFetchTimeoutMs(url = '') {
    const u = String(url || '');
    if (/akdenizgazetesi\.com|sabirgazetesi\.com|hasretgazetesi\.com|basakgazetesi\.com/i.test(u)) {
      return this.SLOW_HOST_TIMEOUT_MS;
    }
    if (/news\.google\.com/i.test(u)) return this.ARTICLE_TIMEOUT_MS;
    return this.ARTICLE_TIMEOUT_MS;
  }

  mapDbRowToItem(row) {
    return {
      id: row.id,
      title: row.title,
      summary: row.summary,
      imageUrl: row.image_url,
      images: Array.isArray(row.images) ? row.images : (row.image_url ? [row.image_url] : []),
      videoUrl: row.video_url || null,
      createdAt: row.created_at,
      sourceUrl: row.source_url,
      sourceName: row.source_name,
      category: row.category,
      verified: row.verified === true,
      isAiGenerated: row.is_ai_generated === true,
      isAiOptimized: row.is_ai_optimized === true,
      fullText: row.full_text || undefined,
    };
  }

  async getPublisherNewsFromDb(limit = 40) {
    const c = this._publisherCache;
    if (c.at && Date.now() - c.at < this.PUBLISHER_CACHE_MS && c.limit >= limit) {
      return c.items.slice(0, limit);
    }
    // Aynı anda gelen istekler tek bir veritabanı sorgusunu paylaşır.
    if (this._publisherInflight) {
      const items = await this._publisherInflight;
      return items.slice(0, limit);
    }
    const fetchLimit = Math.max(limit, 40);
    this._publisherInflight = this._loadPublisherNewsFromDb(fetchLimit)
      .then((items) => {
        // Boş sonuç (bağlantı hatası) önbelleğe yazılmaz; bir sonraki istek tekrar dener.
        if (items.length) this._publisherCache = { at: Date.now(), limit: fetchLimit, items };
        return items;
      })
      .finally(() => {
        this._publisherInflight = null;
      });
    const items = await this._publisherInflight;
    return items.slice(0, limit);
  }

  async _loadPublisherNewsFromDb(limit = 40) {
    const pool = getDbPool();
    if (pool) {
      try {
        const sql = `
          SELECT id, title, summary, image_url, images, created_at, source_url, source_name, category, video_url, verified, is_ai_generated, is_ai_optimized, full_text
          FROM news_items
          WHERE verified = true OR id LIKE 'news-custom-%' OR id LIKE 'news-ai-reporter-%'
          ORDER BY created_at DESC
          LIMIT $1
        `;
        const res = await pool.query(sql, [limit]);
        return res.rows.map((row) => this.mapDbRowToItem(row));
      } catch (err) {
        console.error('❌ PG getPublisherNewsFromDb error:', err.message);
      }
    }

    try {
      const supabase = require('../utils/supabaseClient');
      const { data, error } = await supabase
        .from('news_items')
        .select('id, title, summary, image_url, images, created_at, source_url, source_name, category, video_url, verified, is_ai_generated, is_ai_optimized, full_text')
        .or('verified.eq.true,id.like.news-custom-%,id.like.news-ai-reporter-%')
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) throw new Error(error.message);
      return (data || []).map((row) => this.mapDbRowToItem(row));
    } catch (_) {
      return [];
    }
  }

  /**
   * Son günlerin yerel haberleri. Gazetelerin genel RSS'i yalnızca son ~20 haberi
   * verir; bildirimi giden bir haber 1-2 saatte RSS'ten düşünce listeden de
   * kayboluyordu. Veritabanı süreç başına bir kez okunur (Supabase trafiği için),
   * sonrasında bellekteki liste taşınır.
   */
  async getRecentLocalNews() {
    const cutoff = Date.now() - this.LOCAL_KEEP_DAYS * 24 * 60 * 60 * 1000;
    const keep = (item) =>
      item &&
      item.category !== 'Türkiye' &&
      item.scope !== 'turkey' &&
      !this.isOwnPublisherItem(item) &&
      !this.isJunkContent(item.title, item.summary) &&
      new Date(item.createdAt || 0).getTime() >= cutoff;

    let stored = [];
    const pool = getDbPool();
    if (!this._localNewsLoaded && pool) {
      try {
        const res = await pool.query(
          `SELECT id, title, summary, image_url, images, created_at, source_url, source_name, category, video_url, verified, is_ai_generated, is_ai_optimized, full_text
           FROM news_items
           WHERE category <> 'Türkiye' AND created_at >= $1
           ORDER BY created_at DESC
           LIMIT 150`,
          [new Date(cutoff).toISOString()],
        );
        stored = res.rows.map((row) => this.mapDbRowToItem(row));
        this._localNewsLoaded = true;
      } catch (err) {
        console.warn('[news] recent local news read failed:', err.message);
      }
    }

    const byId = new Map();
    for (const item of [...stored, ...(this.cache.items || [])]) {
      if (keep(item)) byId.set(item.id, item);
    }
    return [...byId.values()];
  }

  /** RSS'ten düşmüş yerel haberleri taze listeye ekler (RSS'teki hali önceliklidir). */
  mergeRecentLocalNews(items, recent, max) {
    const ids = new Set(items.map((item) => item.id));
    const missing = recent.filter((item) => !ids.has(item.id));
    return missing.length === 0 ? items : this.mergeAndDedupeNews([...items, ...missing], max);
  }

  prependToCache(item) {
    this.invalidatePublisherCache();
    if (!item?.id) return;
    const rest = (this.cache.items || []).filter((x) => x.id !== item.id);
    this.cache = {
      fetchedAt: Date.now(),
      items: [item, ...rest],
    };
  }

  extractImageFromItem(itemBlock) {
    const fields = [
      getTagValue(itemBlock, 'description'),
      getTagValue(itemBlock, 'content:encoded'),
    ];
    for (const field of fields) {
      const url = extractImageUrlFromHtml(field);
      if (url) return url;
    }
    const mediaMatch = itemBlock.match(/<media:content[^>]+url="([^"]+)"/i);
    if (mediaMatch) return decodeXmlEntities(mediaMatch[1]);
    const mediaThumb = itemBlock.match(/<media:thumbnail[^>]+url="([^"]+)"/i);
    if (mediaThumb) return decodeXmlEntities(mediaThumb[1]);
    const encMatch = itemBlock.match(/<enclosure[^>]+url="([^"]+)"[^>]*type="[^"]*image[^"]*"/i);
    if (encMatch) return decodeXmlEntities(encMatch[1]);
    const enc2 = itemBlock.match(/<enclosure[^>]+url="([^"]+)"/i);
    if (enc2) return decodeXmlEntities(enc2[1]);
    return '';
  }

  itemQualityScore(item) {
    let score = 0;
    if (this.isOwnPublisherItem(item)) score += 100;
    if (item.verified === true) score += 40;
    if (item.imageUrl) score += 20;
    const url = String(item.sourceUrl || '');
    if (url && !/news\.google\.com/i.test(url)) score += 30;
    if (/akdenizgazetesi\.com|sabirgazetesi\.com|hasretgazetesi\.com|basakgazetesi\.com/i.test(url)) score += 10;
    if (item.sourceName && !/google news/i.test(item.sourceName)) score += 5;
    return score;
  }

  normalizeNewsTitleKey(title = '') {
    return normalizeForCompare(String(title || ''))
      .replace(/\s*-\s*(sabir|hasret|akdeniz|basak|başak|google)\s+gazetesi.*$/i, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .slice(0, 120);
  }

  cleanBptTitle(rawTitle = '') {
    let clean = String(rawTitle || '').replace(/\s+/g, ' ').trim();
    clean = clean.replace(
      /\s*[-–|]\s*(En Son Haber|Ensonhaber|TRT Haber|TRT|Webtekno|Onedio|NTV Haber|NTV Spor|NTVSpor|NTV|Haberler\.com|Sabah|Hürriyet|Sözcü|sozcu\.com\.tr|Milliyet|Fanatik|Cumhuriyet|T24|Goal\.com|TRTSpor|BirGün|OdaTV).*$/i,
      '',
    );
    clean = clean.replace(/^[“"']+|[”"']+$/g, '').trim();
    // SON DAKİKA / FLAŞ kalsın — BPT viral manşet hissi için
    clean = clean.replace(/\b(hakkında|ile ilgili|konusunda)\b/gi, '').replace(/\s{2,}/g, ' ').trim();
    if (clean.length > 0) clean = clean.charAt(0).toUpperCase() + clean.slice(1);
    if (clean.length > 110) {
      const cut = clean.slice(0, 110);
      const lastSpace = cut.lastIndexOf(' ');
      clean = `${(lastSpace > 60 ? cut.slice(0, lastSpace) : cut).trim()}…`;
    }
    return clean.trim();
  }

  isJunkContent(title = '', summary = '') {
    const raw = `${title || ''} ${summary || ''}`;
    const text = normalizeForCompare(raw);

    // 1. Yemek, hamur işi, tatlı, turşu, konserve, pasta, börek tarifleri ve mutfak spam'i
    const hasFoodContext =
      /\b(hamur|hamuru|hamur isi|tatli|borek|corek|kek|pasta|kurabiye|corba|yemek|kofte|tursu|konserve|salata|recel|menemen|kahvalti|lezzet|puf noktasi|puf noktalari|pisir|firin|tava|tencere|kislik|sofra|biber|fasulye|domates|patates|tavuk|sarma|baklava|mihlama|kombe|kahve|ikram)\b/.test(
        text,
      );

    const hasRecipePattern =
      /\b(tarif|tarifi|tarifler|tarifleri|pratik tarif|lezzetli tarif|enfes tarif|nefis tarif|kolay tarif|citir tarif)\b/.test(
        text,
      );

    if (hasFoodContext && hasRecipePattern && !/\b(kamera|yapay zeka|algoritma|yazilim)\b/.test(text)) {
      return true;
    }

    if (
      /\b(hamur|hamuru|hamur isi|ev baklavasi|biskuvi pasta|irmikli borek|ispanakli kis|kapya biber konservesi|tursu hazirlayacaklara|sarma sevenlere|sogan tursusu|el acmasi|havuc toplari|et kofte|kislik menemen|ev yapimi menemen|kislik hazirlik.*konserve)\b/.test(
        text,
      )
    ) {
      return true;
    }

    if (
      /\b(kahvalti sofralarina|sofralara yakisacak|sofralari senlendiren|cay saatlerinin vazgecilmezi|cay saatine|cayin yanina \d+ malzemeli|sofralarin klasigi|ne ikram edilir)\b/.test(
        text,
      )
    ) {
      return true;
    }

    if (
      /\b(nasil pisirilir|yapmanin puf noktalari|dagilmayan sarmanin|taze fasulye kislik nasil|kislik domates boyle|kislik saksuka boyle|cayi yeniden isitmak|kavruluyor)\b/.test(
        text,
      )
    ) {
      return true;
    }

    // 2. Aktüel market indirim / katalog spam'i (A101, BİM, ŞOK, Migros vb.)
    if (
      /\b(a101|bim|sok|migros)\b.*\b(aktuel|katalog|katalogu|indirim|raflarda|raflarina|kacta kapaniyor|kacta aciliyor|urunleri belli oldu|urunleri neler)\b/.test(
        text,
      ) ||
      /\b(aktuel urunler|aktuel urunleri|aktuel katalogu|indirimli urunler|aktuel raflarda)\b/.test(
        text,
      )
    ) {
      return true;
    }

    // 3. Bitkisel kür / vitamin / şifalı ot / gıda ve sağlık clickbait'i
    if (
      /\b(biotin|avokado yagi|sari kantaron|kantaron yagi|biberiye hangi etlerle|toz zencefil|taze mi toz zencefil|lor peyniri tuketenler|ahududu tuketenler|cay tuketenleri ilgilendiriyor|kekik cayi faydalari|ihlamur cayi faydalari|kalsiyumun faydalari|soguk sikim zeytinyagi nedir)\b/.test(
        text,
      ) ||
      /\b(ne ise yarar|faydalari ve riskleri|faydalari ve zararlari|neye iyi gelir|faydalari nelerdir|faydalari neler|zararli mi|zararlari neler|bagisiklik zayifligina dikkat)\b/.test(
        text,
      )
    ) {
      return true;
    }

    // 4. Ev temizliği, leke çıkarma ve dekorasyon clickbait'i
    if (
      /\b(halidan yag lekesi|leke nasil cikar|yesil koltukla hangi hali|koltukla hangi hali|evde temizlik yapanlara|limonlari degerlendirmenin pratik)\b/.test(
        text,
      )
    ) {
      return true;
    }

    // 5. Astroloji, burç, tarot, fal
    if (
      /\b(burc|burclar|burclari|astroloji|tarot|fal|yukselen burc|gunluk burc|dolunay etkisi|yeniay)\b/.test(
        text,
      )
    ) {
      return true;
    }

    // 6. Test, anket, ucuz magazin clickbait
    if (
      /\b(testi coz|senin para yonetim|hangi karakter|testini coz|bikinili|bikini|dekolte|frikik|pisti|ifsa|aldatti)\b/.test(
        text,
      )
    ) {
      return true;
    }

    // 7. Sahte yerelleştirilmiş ulusal SEO spam'i (iPhone satışta mı, saatler geri alınacak mı, banka promosyonu)
    if (
      /\b(iphone \d+ satisa cikti|saatler geri alinacak mi|akbank promosyonu \d+|en ucuz isinma hangisi|butun kedileri.*nereyi secerdi)\b/.test(
        text,
      )
    ) {
      return true;
    }

    // 8. Boş clickbait soru kalıpları
    if (
      /\b(oyle bir sey yapti ki|agizlari acik birakti|gorenler inanamadi|bakin kime ne dedi|bakin ne oldu|saskina cevirdi)\b/.test(
        text,
      )
    ) {
      return true;
    }

    return false;
  }

  isJunkTurkeyNews(title = '', summary = '') {
    return this.isJunkContent(title, summary);
  }

  extractPubDate(itemBlock) {
    const tags = ['pubDate', 'dc:date', 'published', 'updated', 'date'];
    for (const tag of tags) {
      const raw = getTagValue(itemBlock, tag);
      if (!raw) continue;
      const parsed = new Date(raw);
      if (!Number.isNaN(parsed.getTime()) && parsed.getFullYear() >= 2020) {
        return parsed.toISOString();
      }
    }
    return null;
  }

  isEligibleForPush(item) {
    if (this.isJunkContent(item?.title, item?.summary)) {
      console.log(`[news] push atlandı (spam/tarif/aktüel içerik): "${item?.title || ''}"`);
      return false;
    }
    if (item?.category === 'Türkiye' || item?.scope === 'turkey') {
      return false; // Türkiye haberlerine ASLA push bildirim gönderilmez
    }
    // "Düziçi/Osmaniye'de Yeni Gelişme" bildirimi yalnızca içerikte yerel bağ varsa gider.
    if (
      !this.isOwnPublisherItem(item) &&
      !this.isDuziciRelated(item?.title, item?.summary) &&
      !this.isOsmaniyeRelated(item?.title, item?.summary)
    ) {
      console.log(`[news] push atlandı (yerel bağ yok): "${item?.title || ''}"`);
      return false;
    }
    const maxAgeMs = (config.NEWS.PUSH_MAX_AGE_HOURS || 36) * 60 * 60 * 1000;
    const publishedAt = item?.createdAt ? new Date(item.createdAt).getTime() : NaN;
    if (!Number.isFinite(publishedAt) || publishedAt <= 0) {
      console.log(`[news] push atlandı (yayın tarihi yok): "${item?.title || ''}"`);
      return false;
    }
    const ageMs = Date.now() - publishedAt;
    if (ageMs > maxAgeMs) {
      const hoursAgo = Math.round(ageMs / (60 * 60 * 1000));
      console.log(`[news] push atlandı (${hoursAgo} saat önce yayınlandı): "${item.title}"`);
      return false;
    }
    if (ageMs < -5 * 60 * 1000) {
      console.log(`[news] push atlandı (gelecek tarihli): "${item.title}"`);
      return false;
    }
    return true;
  }

  mergeItemPreferBetter(existing, candidate) {
    const ownExisting = this.isOwnPublisherItem(existing);
    const ownCandidate = this.isOwnPublisherItem(candidate);
    if (ownExisting && !ownCandidate) return existing;
    if (ownCandidate && !ownExisting) return candidate;

    // Dış kaynak kopyalarında: ilk yayınlanan kalsın (Sabır 09:00 > Hasret 09:30)
    const ta = new Date(existing?.createdAt || existing?.created_at || 0).getTime();
    const tb = new Date(candidate?.createdAt || candidate?.created_at || 0).getTime();
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
      const earlier = ta <= tb ? existing : candidate;
      const later = ta <= tb ? candidate : existing;
      // Daha iyi görsel/özet varsa erken kayda taşı
      if (
        !earlier.imageUrl &&
        later.imageUrl &&
        this.itemQualityScore(later) > this.itemQualityScore(earlier) + 15
      ) {
        return {
          ...earlier,
          imageUrl: later.imageUrl || earlier.imageUrl,
          summary: earlier.summary || later.summary,
        };
      }
      return earlier;
    }

    return this.itemQualityScore(candidate) > this.itemQualityScore(existing)
      ? candidate
      : existing;
  }

  isOwnPublisherItem(item) {
    if (!item) return false;
    const id = String(item.id || '');
    if (id.startsWith('news-custom-') || id.startsWith('news-ai-reporter-')) return true;
    if (item.verified === true) {
      const name = String(item.sourceName || item.source_name || '').toLowerCase();
      if (name.includes('hepsi')) return true;
    }
    const url = String(item.sourceUrl || item.source_url || '').toLowerCase();
    return url.includes('forvibe.app/duzici-news') || url.includes('forvibe.app/duzici-ai-reporter');
  }

  areDuplicateNews(existing, candidate) {
    return areNewsTitlesDuplicate(existing?.title, candidate?.title, {
      createdAtA: existing?.createdAt || existing?.created_at,
      createdAtB: candidate?.createdAt || candidate?.created_at,
    });
  }

  dedupeNewsList(items) {
    const sorted = [...items].sort((a, b) => {
      const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return tb - ta;
    });
    const kept = [];
    for (const item of sorted) {
      const dupIndex = kept.findIndex((existing) => this.areDuplicateNews(existing, item));
      if (dupIndex >= 0) {
        kept[dupIndex] = this.mergeItemPreferBetter(kept[dupIndex], item);
      } else {
        kept.push(item);
      }
    }
    const own = kept.filter((item) => this.isOwnPublisherItem(item));
    if (own.length === 0) return kept;
    return kept.filter((item) => {
      if (this.isOwnPublisherItem(item)) return true;
      return !own.some((o) => this.areDuplicateNews(o, item));
    });
  }

  async aiDeduplicateNews(items) {
    let aiClient;
    try {
      aiClient = require('./aiClient');
    } catch (_) {
      return items;
    }

    if (!aiClient?.isConfigured?.() || !Array.isArray(items) || items.length <= 1) {
      return items;
    }

    try {
      // Son 48 saat içindeki güncel haberleri aday al
      const recentCutoff = Date.now() - 48 * 60 * 60 * 1000;
      const candidates = items.filter((item) => {
        if (!item?.createdAt) return true;
        return new Date(item.createdAt).getTime() >= recentCutoff;
      });

      if (candidates.length <= 1) return items;

      const inputList = candidates.map((item, idx) => ({
        id: item.id || String(idx),
        title: item.title,
        summary: (item.summary || '').slice(0, 140),
        source: item.sourceName,
        date: item.createdAt,
      }));

      const systemPrompt = `Sen yerel haber editörü ve tekilleştirme uzmanısın.
Sana verilen yerel haber listesinde AYNI gerçek olayı veya gelişmeyi anlatan haberleri bulup gruplandıracaksın.

KURALLAR:
1. SADECE VE SADECE tamamen aynı somut olayı (örneğin aynı kaza, aynı köprünün açılış açıklaması, aynı ziyaret, aynı yangın) anlatan haberleri birleştir.
2. Farklı olaylar (örneğin iki farklı kişinin ziyareti, iki farklı kaza, farklı kurumların açıklamaları) ASLA birleştirilmemelidir.
3. Çıktı olarak sadece ve sadece JSON formatında { "duplicateGroups": [ ["id1", "id2"], ... ] } döndür. Aynı olayı anlatan haber yoksa "duplicateGroups": [] döndür.`;

      const userPrompt = `Aşağıdaki haberleri incele ve aynı olayı anlatanları grupla:\n${JSON.stringify(inputList, null, 2)}`;

      const res = await aiClient.generateJson({ systemPrompt, userPrompt });
      const groups = res?.data?.duplicateGroups;

      if (!Array.isArray(groups) || groups.length === 0) {
        return items;
      }

      console.log(`[news:ai-dedup] AI ${groups.length} adet kopya haber grubu tespit etti.`);

      const itemMap = new Map(items.map((it) => [it.id, it]));
      const idsToRemove = new Set();

      for (const group of groups) {
        if (!Array.isArray(group) || group.length <= 1) continue;
        const groupItems = group.map((id) => itemMap.get(id)).filter(Boolean);
        if (groupItems.length <= 1) continue;

        const best = groupItems.reduce((prev, curr) => this.mergeItemPreferBetter(prev, curr));
        for (const it of groupItems) {
          if (it.id !== best.id) {
            idsToRemove.add(it.id);
            console.log(`[news:ai-dedup] "${it.title}" elendi -> "${best.title}" korundu.`);
          }
        }
      }

      return items.filter((item) => !idsToRemove.has(item.id));
    } catch (err) {
      console.warn('[news:ai-dedup] AI tekilleştirme atlandı:', err.message);
      return items;
    }
  }

  duziciKeywordRe() {
    // İlçe + mahalle/köy/yaygın yerel yer adları ve kurumlar
    // DİKKAT: \b kelime sınırı zorunludur; aksi halde "bellek" -> "ellek" veya "kapatılan" -> "atalan" eşleşir!
    return /\b(duzici|d[uü]zi[cç]i|duzicide|duziciye|duzicinin|d[uü]zi[cç]i('?nde|'?ne|'?nin|'?li)?|yarbasi|yarba[sş]i|ellek|atalan|duldul|d[uü]ld[uü]l|bocekli|b[oö]cekli|uzunban|irfanl|haruniye|ku[sş][cç]u|bostanlar|[uü]z[uü]ml[uü]|cesmeli|[cç]e[sş]meli|g[oö]kd[uü]z[uü]|karaca[oö]ren|a[gğ]izhan|bo[gğ]azi[cç]i|cumhuriyet mah|h[uü]rriyet mah|kurtulu[sş]|karl[iı]k|[cç]ami[cç]i|alibozlu|bay[iı]nd[iı]rl[iı]|[cç]er[cç]io[gğ]lu|g[uü]m[uü][sş]|yenifarsak|p[iı]narba[sş][iı]|ye[sş]ilyurt|ye[sş]ildere|[cç]itli|deveboynu|g[oö]k[cç]ay[iı]r|olukba[sş][iı]|yazlamaz[iı]|selverler|karaguz|karagedik|parsge[cç]it|i[sş]tiklal mah|[cç]iftlik mah|pe[cç]enek|kara[cç]arl[iı])\b/;
  }

  osmaniyeKeywordRe() {
    return /\b(osmaniye|osmaniyeli|kadirli|bah[cç]e|hasanbeyli|toprakkale|s[uü]mba[sş]|d[uü]zi[cç]i|duzici|yarbasi|ellek|atalan|haruniye|cevdetiye|zorkun|karacay|kastabala|aslantas|camici|cebelibereket|yedi ocak|korkut ata|oku|otso|erdinc yilmaz|serdengecti|cenet|kastal|osmaniyespor|fistikcilar|yer fistigi|karatepe)\b/;
  }

  nationalNoiseRe() {
    return /nas[iı]l yap[iı]l[iı]r|i[sş]te tam [oö]l[cç][uü]|tarifi|kabak tatl[iı]|i?neg[oö]l k[oö]fte|manda kaymak|egzama neden|dijital kart nereden|kademeli emeklilik|emekli (maa[sş]|zam|promosyon)|fenerbah[cç]e|galatasaray|be[sş]ikta[sş]|trabzonspor|super lig|s[uü]per lig|transfer iddia|o[gğ]uz ayd[iı]n|okullara g[uü]venlik g[oö]revlisi|2026 kademeli|yks tercih|milyon aday|tercihleri sona|b[oö]l[uü]m|sezon|fragman|dizisi|dizisinde|dizide|youtube('?da)? neden yok|neden yok|ne zaman yay[iı]nlanacak|hangi kanalda|saat ka[cç]ta|canl[iı] izle|reyting|masterchef|survivor|k[iı]z[iı]lc[iı]k [sş]erbeti|yal[iı] [cç]apk[iı]n[iı]|in[sş]aat demiri|hurda demir/;
  }

  farAreaNoiseRe() {
    return /\b(canakkale|[cç]anakkale|istanbul|ankara|izmir|bursa|antalya|adana|mersin|hatay|gaziantep|diyarbak[iı]r|konya|kayseri|zonguldak|samsun|trabzon|eski[sş]ehir|denizli|mu[gğ]la|ayd[iı]n|manisa|bal[iı]kesir|tekirda[gğ]|sakarya|kocaeli|edirne|[cç]orum|tokat|kastamonu|isparta|burdur|afyon|k[uü]tahya|bolu|d[uü]zce|yalova|bilecik|erzin|kirikhan|iskenderun|antakya|dortyol|payas|hassa|reyhanli|samandag|kumluca|serik|aksu|alanya|manavgat|finike|kas|kemer|islahiye|nizip|maras|kahramanmaras|elbistan|afsin|tarsus|silifke|anamur|ceyhan|kozan)\b/;
  }

  isJunkContent(title, summary) {
    const text = normalizeForCompare(`${title || ''} ${summary || ''}`);
    return this.nationalNoiseRe().test(text);
  }

  isJunkTurkeyNews(title, summary) {
    return this.isJunkContent(title, summary);
  }

  isDuziciRelated(title, summary) {
    const text = normalizeForCompare(`${title || ''} ${summary || ''}`);
    const hasOtherCity = this.farAreaNoiseRe().test(text);
    const hasExplicitDuzici = /\b(duzici|d[uü]zi[cç]i|haruniye|yarbasi|yarba[sş]i|ellek|atalan|bocekli|b[oö]cekli)\b/.test(text);
    if (hasOtherCity && !hasExplicitDuzici) {
      return false;
    }
    return this.duziciKeywordRe().test(text);
  }

  /** Başka il/ilçe odaklı haber — Düziçi feed/push'e düşmesin. */
  isNonDuziciRegionalFocus(title, summary) {
    if (this.isDuziciRelated(title, summary)) return false;
    const text = normalizeForCompare(`${title || ''} ${summary || ''}`);
    const otherDistrict =
      /\b(iskenderun|antakya|defne|arsuz|payas|samandag|samanda[gğ]|kadirli|bahce|bah[cç]e|hasanbeyli|toprakkale|s[uü]mba[sş]|ceyhan|imamoglu|karaisali|tarsus|silifke|anamur)\b/;
    if (otherDistrict.test(text)) return true;
    if (this.farAreaNoiseRe().test(text) && !this.isOsmaniyeRelated(title, summary)) return true;
    return false;
  }

  /** Push / liste: yalnızca içerikte Düziçi yer adı / ilçe sinyali. */
  isDuziciNewsItem(title, summary) {
    return this.isDuziciRelated(title, summary);
  }

  isOsmaniyeRelated(title, summary) {
    const text = normalizeForCompare(`${title || ''} ${summary || ''}`);
    const hasOtherCity = this.farAreaNoiseRe().test(text);
    const hasExplicitOsmaniye = /\b(osmaniye|kadirli|bah[cç]e|hasanbeyli|toprakkale|s[uü]mba[sş]|d[uü]zi[cç]i|duzici|haruniye)\b/.test(text);
    if (hasOtherCity && !hasExplicitOsmaniye) {
      return false;
    }
    return this.osmaniyeKeywordRe().test(text);
  }

  isNationalNoise(title, summary) {
    if (this.isJunkContent(title, summary)) return true;
    const text = normalizeForCompare(`${title || ''} ${summary || ''}`);
    if (this.nationalNoiseRe().test(text)) return true;
    // Uzak şehir + yerel sinyal yoksa çöp
    if (this.farAreaNoiseRe().test(text) && !this.isOsmaniyeRelated(title, summary)) {
      return true;
    }
    return false;
  }

  /**
   * Haber kategorisi içeriğe göre belirlenir; kaynağın adı tek başına yetmez.
   * Örn. "Hasret Gazetesi Düziçi" beslemesi genel/ulusal haber de yayınlıyor
   * ("Dev banka altın senaryoları", "TOBB ekim rakamları"); bunlar Düziçi sayılıp
   * "Osmaniye'de Yeni Gelişme" bildirimiyle gidiyordu.
   */
  inferNewsCategory(title = '', summary = '', sourceName = '', { scope = 'auto' } = {}) {
    if (scope === 'turkey') return 'Türkiye';
    if (this.isDuziciRelated(title, summary)) return 'Düziçi';
    if (this.isOsmaniyeRelated(title, summary)) return 'Osmaniye';
    const source = normalizeForCompare(sourceName || '');
    // Yer adı geçmese de gerçekten Düziçi'ye ait yayın yapan kaynaklar.
    if (/hepsi duzici|sabir gazetesi duzici/.test(source)) return 'Düziçi';
    // Yerel gazetelerin yer adı geçmeyen haberleri genelde ulusal gündemdir.
    if (scope === 'duzici' || scope === 'osmaniye') return 'Türkiye';
    if (/hepsi|duzici|haruniye/.test(source)) return 'Düziçi';
    return 'Osmaniye';
  }

  isAkdenizNews(item) {
    if (!item) return false;
    const url = String(item.sourceUrl || item.url || item.source_url || item.link || '').toLowerCase();
    const source = String(item.sourceName || item.source_name || item.source || '').toLowerCase();
    return url.includes('akdenizgazetesi') || source.includes('akdeniz');
  }

  /**
   * Scope'a göre yerel/ilçe haberlerini tut, ulusal gürültüyü ve Akdeniz haberlerini at.
   * Dedicated Düziçi feed'lerde keyword şartını yumuşatır (köy haberleri kaçmasın).
   */
  applyScopeRelevanceFilter(items, { scope = 'auto', filterDuzici = false } = {}) {
    const rawList = Array.isArray(items) ? items : [];
    if (scope === 'turkey') {
      return rawList
        .filter((x) => !this.isJunkTurkeyNews(x.title, x.summary))
        .map((x) => ({
          ...x,
          title: this.cleanBptTitle(x.title),
        }));
    }
    const list = rawList.filter((x) => !this.isAkdenizNews(x));
    if (scope === 'duzici' && !filterDuzici) {
      return list.filter((x) => {
        if (this.isNationalNoise(x.title, x.summary)) return false;
        if (this.isNonDuziciRegionalFocus(x.title, x.summary)) return false;
        return true;
      });
    }
    if (scope === 'duzici') {
      return list.filter((x) => {
        if (this.isNationalNoise(x.title, x.summary)) return false;
        return this.isDuziciRelated(x.title, x.summary);
      });
    }
    if (filterDuzici) {
      return list.filter(
        (x) =>
          !this.isNationalNoise(x.title, x.summary) &&
          this.isDuziciRelated(x.title, x.summary),
      );
    }
    if (scope === 'osmaniye') {
      return list.filter((x) => {
        if (this.isNationalNoise(x.title, x.summary)) return false;
        return this.isOsmaniyeRelated(x.title, x.summary);
      });
    }
    return list.filter((x) => !this.isNationalNoise(x.title, x.summary));
  }

  async resolveArticleUrl(articleUrl) {
    const url = String(articleUrl || '').trim();
    if (!url || !url.startsWith('http')) return url;
    if (!/news\.google\.com|google\.com\/url/i.test(url)) return url;
    try {
      const response = await fetchPage(
        url,
        {
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          dest: 'document',
          mode: 'navigate',
          site: 'cross-site',
        },
        this.getFetchTimeoutMs(url),
      );
      const html = await response.text();
      const $ = cheerio.load(html);
      
      const data = $('c-wiz[data-p]').attr('data-p');
      if (!data) return url;
      
      const obj = JSON.parse(data.replace('%.@.', '["garturlreq",'));
      const payload = {
        'f.req': JSON.stringify([[
          ['Fbv4je', JSON.stringify([...obj.slice(0, -6), ...obj.slice(-2)]), 'null', 'generic']
        ]])
      };

      const postResponse = await fetchWithTimeout(
        'https://news.google.com/_/DotsSplashUi/data/batchexecute',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
            ...buildBrowserHeaders('https://news.google.com/'),
          },
          body: new URLSearchParams(payload).toString(),
        },
        this.ARTICLE_TIMEOUT_MS,
      );

      const rawText = await postResponse.text();
      const cleanedText = rawText.replace(")]}'\n", "");
      const outerArray = JSON.parse(cleanedText);
      const innerDataStr = outerArray[0][2];
      const innerArray = JSON.parse(innerDataStr);
      const decodedUrl = innerArray[1];
      
      return decodedUrl || url;
    } catch (err) {
      console.warn('[news] Google News link decode failed, using original:', err.message);
      return url;
    }
  }

  parseNewsRss(xml, { max = 50, sourceName = '', filterDuzici = false, scope = 'auto' } = {}) {
    const crypto = require('crypto');
    const itemBlocks = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
    let parsed = itemBlocks
      .map((item, index) => {
        const title = getTagValue(item, 'title');
        const link = getTagValue(item, 'link');
        const pubDateIso = this.extractPubDate(item);
        const descriptionRaw = getTagValue(item, 'description');
        const source = getTagValue(item, 'source') || sourceName;
        const imageUrl = this.extractImageFromItem(item);
        const summary = stripHtml(descriptionRaw);
        
        const urlHash = crypto.createHash('md5').update(link || '').digest('hex');
        const resolvedSourceName = sourceName || source;
        return {
          id: `news-${urlHash}`,
          title,
          summary: summary || title,
          imageUrl: imageUrl || null,
          createdAt: pubDateIso,
          sourceUrl: link || null,
          sourceName: resolvedSourceName,
          category: this.inferNewsCategory(title, summary || title, resolvedSourceName, { scope }),
        };
      })
      .filter((x) => x.title && x.sourceUrl && !/google news/i.test(x.sourceName) && !/news\.google\.com/i.test(x.sourceUrl) && !/akdeniz/i.test(x.sourceName));
    parsed = this.applyScopeRelevanceFilter(parsed, { scope, filterDuzici });
    return parsed.slice(0, max);
  }

  async fetchRss(url) {
    if (isBlockedUrl(url)) throw new Error('Engelli yayinci');
    const timeoutMs = this.getFetchTimeoutMs(url) || this.RSS_TIMEOUT_MS;
    try {
      const res = await fetchPage(
        url,
        {
          accept: this.RSS_ACCEPT,
          dest: 'document',
          mode: 'navigate',
          site: 'cross-site',
        },
        timeoutMs,
      );
      return res.text();
    } catch (err) {
      throw new Error(err.message?.includes('alinamadi') ? `RSS alinamadi: ${err.message}` : err.message);
    }
  }

  async resolveSources() {
    // Once city_content.json'daki news.sources'a bak; aktif olanlari kullan.
    try {
      const data = await fileService.readCityContent();
      const fromJson = Array.isArray(data?.news?.sources) ? data.news.sources : null;
      if (fromJson && fromJson.length > 0) {
        const active = fromJson
          .filter((s) => s && s.url && s.isActive !== false && !isBlockedSource(s))
          .map((s) => ({
            url: String(s.url),
            name: String(s.name || ''),
            filterDuzici: s.filterDuzici === true,
            scope: String(s.scope || 'auto'),
          }));
        if (active.length > 0) return active;
      }
    } catch (_) {
      // JSON okunamazsa config'e dus.
    }
    return config.NEWS.SOURCES.filter((s) => s && s.url && s.isActive !== false && !isBlockedSource(s));
  }

  async scrapeNews({ max = 100 } = {}) {
    const allItems = [];

    const sources = await this.resolveSources();
    const batchSize = 3;
    for (let offset = 0; offset < sources.length; offset += batchSize) {
      const batch = sources.slice(offset, offset + batchSize);
      const results = await Promise.allSettled(
        batch.map(async (src) => {
          const xml = await this.fetchRss(src.url);
          const perSourceMax =
            src.scope === 'duzici' && src.filterDuzici !== true ? 50 : 35;
          return this.parseNewsRss(xml, {
            max: perSourceMax,
            sourceName: src.name,
            filterDuzici: src.filterDuzici === true,
            scope: src.scope || 'auto',
          });
        }),
      );
      for (let i = 0; i < results.length; i++) {
        const result = results[i];
        const src = batch[i];
        if (result.status === 'fulfilled') {
          allItems.push(...result.value);
        } else {
          console.warn(`[news] ${src.name} atlandi:`, result.reason?.message || result.reason);
        }
      }
    }

    // Sabır Gazetesi ve diğer kaynaklar gerçek yayın tarihli RSS üzerinden çekilir
    const merged = this.mergeAndDedupeNews(allItems, max);
    if (merged.length === 0) {
      throw new Error('Hicbir kaynaktan haber alinamadi.');
    }
    return merged;
  }

  mergeAndDedupeNews(allItems, max) {
    const enriched = allItems.map((raw) => ({
      ...raw,
      category: raw.category || this.inferNewsCategory(raw.title, raw.summary, raw.sourceName),
    }));
    // Son güvenlik ağı: sync'e yerel kaynaklardan gelen ulusal çöp girmesin (ancak Türkiye kategorisindeki haberler BPT kurallarıyla süzülür)
    const cleaned = enriched.filter((item) => {
      if (isBlockedNewsItem(item)) return false;
      if (item.category === 'Türkiye' || item.scope === 'turkey') {
        return !this.isJunkTurkeyNews(item.title, item.summary);
      }
      return !this.isNationalNoise(item.title, item.summary);
    });
    // Yalnızca görselli haberleri tut (resimsiz dış kaynak haberleri elenir)
    const withImages = cleaned.filter((item) => {
      if (this.isOwnPublisherItem(item)) return true;
      return item.imageUrl && String(item.imageUrl).trim().length > 0;
    });
    const merged = this.dedupeNewsList(withImages);
    const maxAgeMs = 90 * 24 * 60 * 60 * 1000;
    const cutoff = Date.now() - maxAgeMs;
    const fresh = merged.filter((item) => {
      if (!item.createdAt) return true;
      return new Date(item.createdAt).getTime() >= cutoff;
    });
    fresh.sort((a, b) => {
      const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return tb - ta;
    });

    // Düziçi, Osmaniye ve Türkiye dengeli gelsin (biri diğerini boğmasın)
    const isTurkeyCat = (item) => item.category === 'Türkiye' || item.scope === 'turkey';
    const isDuziciCat = (item) => !isTurkeyCat(item) && this.isDuziciNewsItem(item.title, item.summary);
    const duzici = fresh.filter(isDuziciCat);
    const osmaniye = fresh.filter((item) => !isTurkeyCat(item) && !isDuziciCat(item));
    const turkey = fresh.filter(isTurkeyCat);

    duzici.sort((a, b) => {
      const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return tb - ta;
    });
    osmaniye.sort((a, b) => {
      const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return tb - ta;
    });
    turkey.sort((a, b) => {
      const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return tb - ta;
    });

    const targetD = Math.min(duzici.length, Math.max(25, Math.ceil(max * 0.4)));
    const targetO = Math.min(osmaniye.length, Math.max(15, Math.floor(max * 0.25)));
    const targetT = Math.min(turkey.length, Math.max(30, Math.floor(max * 0.35)));
    const picked = [...duzici.slice(0, targetD), ...osmaniye.slice(0, targetO), ...turkey.slice(0, targetT)];
    picked.sort((a, b) => {
      const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return tb - ta;
    });
    if (picked.length >= max) return picked.slice(0, max);
    // Kalan slotları diğer gruptan doldur
    const ids = new Set(picked.map((i) => i.id));
    for (const item of fresh) {
      if (picked.length >= max) break;
      if (ids.has(item.id)) continue;
      picked.push(item);
      ids.add(item.id);
    }
    return picked.slice(0, max);
  }

  async enrichItemsFromCache(items) {
    const urls = items.map((item) => item.sourceUrl).filter(Boolean);
    if (urls.length === 0) return items;

    const pool = getDbPool();
    if (pool) {
      try {
        const sql = `
          SELECT source_url, image_url, full_text, category, images
          FROM news_items
          WHERE source_url = ANY($1::text[])
        `;
        const res = await pool.query(sql, [urls]);
        const cacheByUrl = new Map((res.rows || []).map((row) => [row.source_url, row]));
        return items.map((item) => {
          const cached = cacheByUrl.get(item.sourceUrl);
          if (!cached) return item;
          const fullText = cached.full_text && cached.full_text.trim().length > 0
            ? cached.full_text
            : (item.fullText || null);
          return {
            ...item,
            imageUrl: item.imageUrl || cached.image_url || null,
            images: Array.isArray(cached.images) ? cached.images : (cached.image_url ? [cached.image_url] : (item.imageUrl ? [item.imageUrl] : [])),
            category: item.category || cached.category || this.inferNewsCategory(item.title, item.summary, item.sourceName),
            fullText,
          };
        });
      } catch (err) {
        console.error('❌ Direct PG news cache read failed:', err.message);
      }
    }

    try {
      const supabase = require('../utils/supabaseClient');
      const allData = [];
      const chunkSize = 20;
      for (let i = 0; i < urls.length; i += chunkSize) {
        const chunk = urls.slice(i, i + chunkSize);
        const { data, error } = await supabase
          .from('news_items')
          .select('source_url, image_url, full_text, category, images')
          .in('source_url', chunk);
        if (error) throw error;
        if (data) allData.push(...data);
      }

      const cacheByUrl = new Map((allData || []).map((row) => [row.source_url, row]));
      return items.map((item) => {
        const cached = cacheByUrl.get(item.sourceUrl);
        if (!cached) return item;
        const fullText = cached.full_text && cached.full_text.trim().length > 0
          ? cached.full_text
          : (item.fullText || null);
        return {
          ...item,
          imageUrl: item.imageUrl || cached.image_url || null,
          images: Array.isArray(cached.images) ? cached.images : (cached.image_url ? [cached.image_url] : (item.imageUrl ? [item.imageUrl] : [])),
          category: item.category || cached.category || this.inferNewsCategory(item.title, item.summary, item.sourceName),
          fullText,
        };
      });
    } catch (err) {
      console.error('❌ Supabase news cache read failed:', err.message);
      return items;
    }
  }

  async getNews({ forceRefresh = false, max = 20 } = {}) {
    const now = Date.now();
    const isFresh = now - this.cache.fetchedAt < config.NEWS.CACHE_TTL_MS;

    // 1. Memory cache is fresh -> return immediately (publisher inject)
    if (!forceRefresh && isFresh && this.cache.items.length > 0) {
      return this.withPublisherNews(this.cache.items, max);
    }

    // 2. Memory cache is stale -> return immediately and refresh in background
    if (!forceRefresh && this.cache.items.length > 0) {
      console.log('[news] Returning stale memory cache, refreshing in background...');
      this._refreshNewsBackground(max).catch(() => {});
      return this.withPublisherNews(this.cache.items, max);
    }

    // 3. Memory cache is empty -> check database (fast cache fallback)
    if (!forceRefresh) {
      const pool = getDbPool();
      if (pool) {
        try {
          const sql = `
            SELECT id, title, summary, image_url, images, created_at, source_url, source_name, category, video_url, verified, is_ai_generated, is_ai_optimized, full_text
            FROM news_items
            ORDER BY created_at DESC
            LIMIT 100
          `;
          const res = await pool.query(sql);
          if (res.rows && res.rows.length > 0) {
            const dbItems = res.rows
              .map(row => this.mapDbRowToItem(row))
              .filter(item => !this.isJunkContent(item.title, item.summary));
            this.cache = {
              fetchedAt: 0,
              items: dbItems,
            };
            console.log(`[news] Loaded ${dbItems.length} items from PG cache. Refreshing from RSS in background...`);
            this._refreshNewsBackground(max).catch(() => {});
            return dbItems.slice(0, max);
          }
        } catch (pgErr) {
          console.error('❌ PG news read fallback failed:', pgErr.message);
        }
      }

      try {
        console.log('[news] Memory cache is empty, trying Supabase DB cache...');
        const supabase = require('../utils/supabaseClient');
        const { data, error } = await supabase
          .from('news_items')
          .select('id, title, summary, image_url, images, created_at, source_url, source_name, category, video_url, verified, is_ai_generated, is_ai_optimized, full_text')
          .order('created_at', { ascending: false })
          .limit(100);

        if (!error && data && data.length > 0) {
          const dbItems = data
            .map(row => this.mapDbRowToItem(row))
            .filter(item => !this.isJunkContent(item.title, item.summary));

          // Populate memory cache (mark fetchedAt as old so background refresh triggers)
          this.cache = {
            fetchedAt: 0,
            items: dbItems,
          };

          console.log(`[news] Loaded ${dbItems.length} items from Supabase cache. Refreshing from RSS in background...`);
          this._refreshNewsBackground(max).catch(() => {});
          return dbItems.slice(0, max);
        }
      } catch (dbErr) {
        console.error('❌ Supabase news read fallback failed:', dbErr.message);
      }
    }

    // 4. Fallback (cold start AND database empty, or forceRefresh) -> fetch synchronously
    return this._fetchAndCacheNews(max);
  }

  async withPublisherNews(items, max) {
    try {
      const specialCalendarService = require('./specialCalendarService');
      const todaySpecial = specialCalendarService.getTodaySpecialNews();
      const publisherItems = await this.getPublisherNewsFromDb(30);
      const combined = [
        ...(todaySpecial ? [todaySpecial] : []),
        ...publisherItems,
        ...items,
      ];
      if (!combined.length) return items.slice(0, max);
      return this.mergeAndDedupeNews(combined, max);
    } catch (err) {
      console.warn('[news] withPublisherNews failed:', err.message);
      return items.slice(0, max);
    }
  }

  async _refreshNewsBackground(max) {
    try {
      await this._fetchAndCacheNews(max);
      console.log('[news] Background news refresh complete.');
    } catch (e) {
      console.warn('[news] Background news refresh failed:', e.message);
    }
  }

  async _fetchAndCacheNews(max) {
    if (this._currentRefreshPromise) {
      console.log('[news] Fetch already in progress, waiting for existing promise...');
      const items = await this._currentRefreshPromise;
      return items.slice(0, max);
    }

    this._currentRefreshPromise = (async () => {
      const now = Date.now();
      let items = await this.scrapeNews({ max: Math.max(max, 120) });
      items = await this.enrichItemsFromCache(items);
      items = this.mergeRecentLocalNews(items, await this.getRecentLocalNews(), Math.max(max, 120));
      try {
        const publisherItems = await this.getPublisherNewsFromDb(40);
        if (publisherItems.length > 0) {
          items = this.mergeAndDedupeNews([...publisherItems, ...items], Math.max(max, 120));
        }
      } catch (pubErr) {
        console.warn('[news] Publisher news merge skipped:', pubErr.message);
      }

      // AI Anlamsal Tekilleştirme (Semantic Deduplication)
      try {
        items = await this.aiDeduplicateNews(items);
      } catch (aiErr) {
        console.warn('[news] AI tekilleştirme hatası:', aiErr.message);
      }
      this.cache = {
        fetchedAt: now,
        items,
      };

      // Supabase cache sync (awaited within the lock so it runs atomically)
      try {
        await this._syncNewsToSupabase(items);
      } catch (err) {
        console.error('❌ Supabase news cache sync error:', err.message);
      }

      return items;
    })();

    try {
      const items = await this._currentRefreshPromise;
      return items.slice(0, max);
    } finally {
      this._currentRefreshPromise = null;
    }
  }

  async _syncNewsToSupabase(items) {
    try {
      const newsPushLog = require('../utils/newsPushLog');
      const pool = getDbPool();

      // Kendi yayıncı haberlerini RSS sync ile ezme (verified/video/full_text korunur)
      const syncItems = items.filter(
        (item) =>
          !(item?.id || '').startsWith('news-custom-') &&
          !(item?.id || '').startsWith('news-ai-reporter-') &&
          item?.verified !== true,
      );

      if (syncItems.length === 0) return;

      const ids = syncItems.map(item => item.id);
      const urls = [...new Set(syncItems.map(item => item.sourceUrl).filter(Boolean))];

      let existing = [];
      let existingByUrl = [];
      let recentRows = [];

      if (pool) {
        try {
          const resIds = await pool.query(
            `SELECT id, title, summary, category, image_url, source_url, created_at,
                    (full_text IS NOT NULL) AS has_full_text
             FROM news_items WHERE id = ANY($1::text[])`,
            [ids],
          );
          existing = resIds.rows || [];
          if (urls.length > 0) {
            const resUrls = await pool.query('SELECT id, title, source_url, created_at FROM news_items WHERE source_url = ANY($1::text[])', [urls]);
            existingByUrl = resUrls.rows || [];
          }
          // Farklı kaynaklardan (ör. Sabır vs Hasret vs İHA) farklı id/url ile gelen
          // aynı konudaki haberleri yakalamak için son 72 saatlik başlıkları da kontrol et
          const resRecent = await pool.query(
            `SELECT id, title, source_url, created_at
             FROM news_items
             WHERE created_at >= NOW() - INTERVAL '72 hours'
             ORDER BY created_at DESC
             LIMIT 300`,
          );
          recentRows = resRecent.rows || [];
        } catch (pgErr) {
          console.error('[news] PG existing check error:', pgErr.message);
        }
      } else {
        try {
          const { requireSupabaseAdmin } = require('../utils/supabaseAdmin');
          const db = requireSupabaseAdmin();
          const { data } = await db.from('news_items').select('id, title, source_url, created_at').in('id', ids);
          if (data) existing = data;
          const cutoff = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
          const { data: rec } = await db
            .from('news_items')
            .select('id, title, source_url, created_at')
            .gte('created_at', cutoff)
            .order('created_at', { ascending: false })
            .limit(300);
          if (rec) recentRows = rec;
        } catch (_) {}
      }

        const existingIds = new Set([
        ...existing.map((row) => row.id),
          ...existingByUrl.map((row) => row.id),
        ]);
        const existingUrls = new Set(existingByUrl.map((row) => row.source_url).filter(Boolean));
        const existingTitleKeys = new Set(
        [...existing, ...existingByUrl, ...recentRows]
            .map((row) => this.normalizeNewsTitleKey(row.title))
            .filter(Boolean),
        );
      const existingRows = [...existing, ...existingByUrl, ...recentRows];

      // Her yeni haber yüzlerce mevcut kayıtla karşılaştırılır; ücretsiz sunucuda
      // olay döngüsü kilitlenmesin diye her birkaç haberde bir başka isteklere sıra verilir.
      const newItems = [];
      for (let i = 0; i < syncItems.length; i++) {
        if (i > 0 && i % 15 === 0) await yieldToEventLoop();
        const item = syncItems[i];
        if (existingIds.has(item.id)) continue;
        if (item.sourceUrl && existingUrls.has(item.sourceUrl)) continue;
        const titleKey = this.normalizeNewsTitleKey(item.title);
        if (titleKey && existingTitleKeys.has(titleKey)) continue;
        if (existingRows.some((row) => this.areDuplicateNews(row, item))) continue;
        newItems.push(item);
      }

      // Aynı sync turunda Sabır+Hasret gibi kopyaları tekilleştir (ilk kalan)
      const uniqueNewItems = [];
      for (const item of [...newItems].sort((a, b) => {
        const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
        const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
        return ta - tb;
      })) {
        if (uniqueNewItems.some((kept) => this.areDuplicateNews(kept, item))) continue;
        uniqueNewItems.push(item);
      }

      // 1. Yeni gelen haberlerin tam metinlerini ve görsellerini hemen çek
      if (uniqueNewItems.length > 0) {
        console.log(`[news] ${uniqueNewItems.length} yeni haber tespit edildi. Senkronizasyon öncesi tam metinler çekiliyor...`);
        await Promise.all(
          uniqueNewItems.slice(0, 5).map(async (item) => {
            try {
              if (!item.sourceUrl || /news\.google\.com/i.test(item.sourceUrl)) return;
              const details = await this.fetchArticleDetails(item.sourceUrl);
              if (details.fullText && details.fullText.trim().length > 0) {
                item.fullText = details.fullText.trim();
              }
              if (details.imageUrl && details.imageUrl.trim().length > 0) {
                item.imageUrl = details.imageUrl.trim();
              }
              if (details.images && details.images.length > 0) {
                item.images = details.images;
              }
            } catch (err) {
              console.warn(`[news] Yeni haber detayı anında çekilemedi (${item.sourceUrl}):`, err.message);
            }
          }),
        );
      }

      // DB'ye yazarken: mevcut kayıtlara konu-kopyası olan YENİ satırları atla (Hasret vs Sabır)
      const skipInsertIds = new Set();
      for (let i = 0; i < syncItems.length; i++) {
        if (i > 0 && i % 15 === 0) await yieldToEventLoop();
        const item = syncItems[i];
        if (existingIds.has(item.id)) continue;
        const titleKey = this.normalizeNewsTitleKey(item.title);
        if ((titleKey && existingTitleKeys.has(titleKey)) ||
            existingRows.some((row) => this.areDuplicateNews(row, item))) {
          skipInsertIds.add(item.id);
        }
      }
      if (skipInsertIds.size > 0) {
        console.log(`[news] ${skipInsertIds.size} kopya haber DB'ye yazılmadı (benzer başlık).`);
      }
      // Render ücretsiz planında giden trafik 5 GB ile sınırlı: DB'de zaten aynı
      // haliyle duran haberleri her 10 dakikada bir yeniden yazma.
      const existingById = new Map(existing.map((row) => [row.id, row]));
      const isUnchanged = (item) => {
        const row = existingById.get(item.id);
        if (!row) return false;
        return (
          (row.title || '') === (item.title || '') &&
          (row.summary || '') === (item.summary || '') &&
          (row.category || 'Düziçi') === (item.category || 'Düziçi') &&
          (!item.fullText || row.has_full_text === true) &&
          (!item.imageUrl || row.image_url === item.imageUrl)
        );
      };
      const filteredSync = this.dedupeNewsList(
        syncItems.filter((item) => !skipInsertIds.has(item.id) && !isUnchanged(item)),
      );

      if (pool && filteredSync.length > 0) {
        try {
          for (const item of filteredSync) {
            const sql = `
              INSERT INTO news_items (
                id, title, summary, full_text, image_url, images, created_at,
                source_url, source_name, category, fetched_at, is_ai_generated, is_ai_optimized
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), $11, $12)
              ON CONFLICT (id) DO UPDATE SET
                title = EXCLUDED.title,
                summary = EXCLUDED.summary,
                full_text = COALESCE(EXCLUDED.full_text, news_items.full_text),
                image_url = COALESCE(EXCLUDED.image_url, news_items.image_url),
                images = COALESCE(EXCLUDED.images, news_items.images),
                category = EXCLUDED.category,
                fetched_at = NOW()
            `;
            await pool.query(sql, [
              item.id,
              item.title,
              item.summary,
              item.fullText || null,
              item.imageUrl,
              Array.isArray(item.images) ? item.images : (item.imageUrl ? [item.imageUrl] : []),
              item.createdAt || new Date().toISOString(),
              item.sourceUrl,
              item.sourceName,
              item.category || 'Düziçi',
              item.isAiGenerated || false,
              item.isAiOptimized || false,
            ]);
          }
          console.log(`[news] ${filteredSync.length} news items synced to PostgreSQL.`);
        } catch (upsertError) {
          console.error('❌ PostgreSQL news upsert error:', upsertError.message);
        }
      }

      // Eski haberleri temizle (14 günden eski kayıtları otomatik sil)
      this.pruneOldNews({ retentionDays: 14 }).catch(() => {});


      // 2. Haberler yazıldıktan SONRA push bildirimi gönder
      if (uniqueNewItems.length > 0) {
          try {
            const fcmService = require('./fcmService');
            if (!fcmService.isFcmConfigured()) {
              console.warn('[news] FCM yapılandırılmamış (FIREBASE_SERVICE_ACCOUNT_JSON). Push atlanıyor.');
            } else {
              let pushCount = 0;
            const pushedKeysThisRun = new Set();

            for (const item of uniqueNewItems.slice(0, 5)) {
                if (!this.isEligibleForPush(item)) {
                  continue;
                }
              const titleKey = this.normalizeNewsTitleKey(item.title);
              if (await newsPushLog.wasPushed(item.id, titleKey)) {
                console.log(`[news] push atlandı (daha önce gönderildi / aynı konu): "${item.title}"`);
                continue;
              }
              if (titleKey && pushedKeysThisRun.has(titleKey)) {
                continue;
              }
              if (
                [...pushedKeysThisRun].length > 0 &&
                uniqueNewItems.some(
                  (other) =>
                    other !== item &&
                    pushedKeysThisRun.has(this.normalizeNewsTitleKey(other.title)) &&
                    this.areDuplicateNews(other, item),
                )
              ) {
                  continue;
                }

              const isDuzici = this.isDuziciNewsItem(item.title, item.summary);
                const topic = isDuzici ? 'news_duzici' : 'news_osmaniye';
                const pushTitle = isDuzici ? "Düziçi'nde Yeni Gelişme 📰" : "Osmaniye'de Yeni Gelişme 📰";

              const claimed = await newsPushLog.claimPush({
                id: item.id,
                titleKey,
                title: item.title,
                topic,
                createdAt: item.createdAt,
              });
              if (!claimed) {
                console.log(`[news] push atlandı (DB kilit / benzer başlık daha önce atıldı): "${item.title}"`);
                continue;
              }
              if (titleKey) pushedKeysThisRun.add(titleKey);

              const collapseKey = `news_${String(item.id || titleKey).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 56)}`;

                console.log(`[news] FCM bildirim gönderiliyor: "${item.title}" -> Konu: ${topic}`);
                const result = await fcmService.sendToTopic(topic, {
                  title: pushTitle,
                  body: item.title,
                  collapseKey,
                  data: {
                    route: String(item.id),
                  },
                });

                if (result.success) {
                  pushCount += 1;
                } else {
                  await newsPushLog.releasePush(item.id);
                  console.error(`[news] FCM başarısız (${item.id}):`, result.error);
                }
              }

              if (pushCount > 0) {
                console.log(`[news] ${pushCount} haber bildirimi gönderildi.`);
              }
            }
          } catch (pushErr) {
            console.error('[news] Push bildirimleri gönderilemedi:', pushErr.message);
        }
      }

      // Arka planda yeni eklenen veya tam metni bulunmayan haberleri pre-fetch et
      this.preFetchFullTexts(syncItems).catch(err => {
        console.error('❌ Background news pre-fetch trigger error:', err.message);
      });

      // 60 günden eski dış kaynak haberlerini otomatik temizle (günde 1 kez)
      this.cleanupOldScrapedNews().catch(err => {
        console.error('❌ Background news cleanup error:', err.message);
      });
    } catch (err) {
      console.error('❌ Supabase news cache sync failed:', err.message);
    }
  }

  async cleanupOldScrapedNews({ retentionDays = 60 } = {}) {
    try {
      const now = Date.now();
      if (this._lastCleanupAt && (now - this._lastCleanupAt < 24 * 60 * 60 * 1000)) {
        return;
      }
      this._lastCleanupAt = now;

      const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
      const pool = getDbPool();

      if (pool) {
        try {
          const sql = `
            DELETE FROM news_items
            WHERE created_at < $1
              AND verified = false
              AND is_ai_generated = false
              AND id NOT LIKE 'news-custom-%'
              AND id NOT LIKE 'news-ai-reporter-%'
          `;
          const res = await pool.query(sql, [cutoff]);
          if (res.rowCount > 0) {
            console.log(`🧹 [news] Auto-cleaned ${res.rowCount} scraped news items older than ${retentionDays} days via PG.`);
          }
          return;
        } catch (pgErr) {
          console.error('❌ PG Old news auto-cleanup error:', pgErr.message);
        }
      }

      const supabase = require('../utils/supabaseClient');
      const { data, error } = await supabase
        .from('news_items')
        .delete()
        .lt('created_at', cutoff)
        .eq('verified', false)
        .eq('is_ai_generated', false)
        .not('id', 'like', 'news-custom-%')
        .not('id', 'like', 'news-ai-reporter-%')
        .select('id');

      if (error) {
        console.error('❌ Old news auto-cleanup error:', error.message);
      } else if (data && data.length > 0) {
        console.log(`🧹 [news] Auto-cleaned ${data.length} scraped news items older than ${retentionDays} days.`);
      }
    } catch (err) {
      console.error('❌ Old news auto-cleanup exception:', err.message);
    }
  }

  async optimizeNewsWithAI({ title, fullText }) {
    const aiClient = require('./aiClient');
    if (!aiClient.isConfigured()) {
      throw new Error('AI client is not configured.');
    }

    const systemPrompt =
      'Sen Düziçi ve Osmaniye bölgesi için çalışan usta ve profesyonel bir yerel haber editörüsün. ' +
      'Görevin, sana verilen ham haber içeriğini gazete kalitesinde, akıcı, zengin ve sürükleyici ' +
      'bütünleşik bir haber metnine dönüştürmektir. ' +
      'Gereksiz site reklamlarını, "ayrıntılar için tıklayın", spam linkleri tamamen temizle. ' +
      'Haberin olay akışını bozmadan, okuyucunun keyifle okuyacağı zengin ve net 2-3 paragraflık bir haber gövdesi oluştur. ' +
      'Yanıtını sadece belirtilen JSON formatında ver.';

    const userPrompt =
      `Ham Haber Başlığı: ${title}\n\n` +
      `Ham Haber Gövde Metni:\n${fullText}\n\n` +
      `GÖREV TALİMATLARI:\n` +
      `1. title: Haber için ilgi çekici, profesyonel ve imlası düzgün yeni bir başlık yaz (max 100 karakter).\n` +
      `2. summary: Bildirim ve liste kartları için 2 cümlelik net bir özet yaz (max 220 karakter).\n` +
      `3. fullText: Haberin tamamını akıcı, profesyonel 2 ila 4 paragraftan oluşan tek ve bütünleşik bir haber yazısı olarak kaleme al. Paragraflar arasında çift satır boşluğu bırak. Markdown (#, *) veya HTML etiketleri kullanma.\n\n` +
      `JSON FORMATI:\n` +
      `{\n` +
      `  "title": "...",\n` +
      `  "summary": "...",\n` +
      `  "fullText": "..."\n` +
      `}`;

    const { data } = await aiClient.generateJson({ systemPrompt, userPrompt });
    return {
      title: data.title || title,
      summary: data.summary || '',
      fullText: data.fullText || fullText,
    };
  }

  async preFetchFullTexts(items) {
    const urls = items.map(item => item.sourceUrl).filter(Boolean);
    if (urls.length === 0) return;

    try {
      const pool = getDbPool();
      let cachedByUrl = new Map();

      if (pool) {
        try {
          const res = await pool.query('SELECT source_url, full_text, image_url, is_ai_optimized FROM news_items WHERE source_url = ANY($1::text[])', [urls]);
          cachedByUrl = new Map((res.rows || []).map((row) => [row.source_url, row]));
        } catch (_) {}
      }

      const itemsToFetch = items.filter((item) => {
        if (!item.sourceUrl) return false;
        const cached = cachedByUrl.get(item.sourceUrl);
        const hasText = cached?.full_text && cached.full_text.trim().length > 80;
        const hasImage = (cached?.image_url && cached.image_url.trim()) || (item.imageUrl && item.imageUrl.trim());
        return !hasText || !hasImage;
      });

      if (itemsToFetch.length === 0) return;

      console.log(`[news] Arka planda ${itemsToFetch.length} adet haber detayi cekiliyor...`);

      const limit = 3;
      for (let i = 0; i < itemsToFetch.length; i += limit) {
        const chunk = itemsToFetch.slice(i, i + limit);
        await Promise.all(chunk.map(async (item) => {
          try {
            let targetUrl = item.sourceUrl;
            if (/news\.google\.com/i.test(targetUrl || '')) {
              targetUrl = await this.resolveArticleUrl(targetUrl);
            }
            if (!targetUrl || /news\.google\.com/i.test(targetUrl)) {
              return;
            }
            const details = await this.fetchArticleDetails(targetUrl);
            const update = {};

            // AI Beautification
            let optimized = null;
            let beautifyEnabled = config.AI_NEWS.BEAUTIFY_SCRAPED;
            let cityContent = null;
            try {
              cityContent = await fileService.readCityContent();
              if (cityContent?.aiNewsSettings?.beautifyScraped !== undefined) {
                beautifyEnabled = cityContent.aiNewsSettings.beautifyScraped === true;
              }
            } catch (_) {}

            // Yapay zekâ metni 2-4 paragrafa indirir; isim/fiyat listeleri kaybolmasın
            const hasList = /^(?:\d+\. |• )/m.test(details.fullText || '');
            if (beautifyEnabled && !hasList && details.fullText && details.fullText.trim().length > 80) {
              try {
                const settings = cityContent?.aiNewsSettings || {};
                const dailyLimit = Number(settings.beautifyDailyLimit ?? 25);
                const today = new Date().toISOString().slice(0, 10);
                let countToday = Number(settings.beautifyCountToday || 0);
                if (settings.beautifyCountDate !== today) {
                  countToday = 0;
                }
                const alreadyOptimized = cachedByUrl.get(item.sourceUrl)?.is_ai_optimized === true;
                if (!alreadyOptimized && (dailyLimit <= 0 || countToday < dailyLimit)) {
                console.log(`[news-ai] Optimizing scraped article with AI: ${item.sourceUrl}`);
                optimized = await this.optimizeNewsWithAI({
                  title: item.title,
                  fullText: details.fullText
                });
                  if (optimized && cityContent) {
                    settings.beautifyCountDate = today;
                    settings.beautifyCountToday = countToday + 1;
                    settings.lastBeautifyAt = new Date().toISOString();
                    settings.lastBeautifyOk = true;
                    cityContent.aiNewsSettings = settings;
                    await fileService.writeCityContent(cityContent, { automated: true }).catch(() => {});
                  }
                }
              } catch (aiErr) {
                console.warn(`[news-ai] AI optimization failed for ${item.sourceUrl}:`, aiErr.message);
              }
            }

            if (optimized) {
              update.title = optimized.title;
              update.summary = optimized.summary;
              update.full_text = optimized.fullText;
              update.is_ai_optimized = true;
            } else {
              if (details.fullText && details.fullText.trim().length > 0) {
                update.full_text = details.fullText;
              }
            }

            if (details.imageUrl && details.imageUrl.trim().length > 0) {
              update.image_url = details.imageUrl;
            }
            if (details.images && details.images.length > 0) {
              update.images = details.images;
            }
            if (Object.keys(update).length > 0 && pool) {
              try {
                const setClauses = [];
                const values = [];
                let idx = 1;
                for (const [key, val] of Object.entries(update)) {
                  setClauses.push(`${key} = $${idx++}`);
                  values.push(val);
                }
                values.push(item.sourceUrl);
                const sql = `UPDATE news_items SET ${setClauses.join(', ')} WHERE source_url = $${idx}`;
                await pool.query(sql, values);
              console.log(`[news] Arka planda haber detayi onbellege alindi: ${item.sourceUrl}`);
              } catch (updateErr) {
                console.error('[news] PG update news detail error:', updateErr.message);
              }
            }
          } catch (e) {
            console.error(`[news] Arka planda haber detayi cekme basarisiz (${item.sourceUrl}):`, e.message);
          }
        }));
      }
    } catch (err) {
      console.error('❌ Arka plan haber onbellekleme kontrolu basarisiz:', err.message);
    }
  }

  extractContainerContent(html, regex) {
    const match = html.match(regex);
    if (!match) return null;
    const startTag = match[0];
    const tagMatch = startTag.match(/^<([a-z1-6]+)/i);
    if (!tagMatch) return null;
    const tagName = tagMatch[1].toLowerCase();
    
    const startIdx = html.indexOf(startTag);
    const contentStartIdx = startIdx + startTag.length;
    
    const openToken = `<${tagName}`;
    const closeToken = `</${tagName}>`;
    
    const openRegex = new RegExp(openToken.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&'), 'i');
    const closeRegex = new RegExp(closeToken.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&'), 'i');
    
    let openTags = 1;
    let pos = contentStartIdx;
    
    const regexIndexOf = (str, re, start) => {
      const idx = str.substring(start).search(re);
      return idx >= 0 ? idx + start : -1;
    };
    
    while (openTags > 0 && pos < html.length) {
      const nextOpen = regexIndexOf(html, openRegex, pos);
      const nextClose = regexIndexOf(html, closeRegex, pos);
      
      if (nextClose === -1) break;
      
      if (nextOpen !== -1 && nextOpen < nextClose) {
        openTags++;
        pos = nextOpen + openToken.length;
      } else {
        openTags--;
        pos = nextClose + closeToken.length;
      }
    }
    
    return html.slice(contentStartIdx, pos - closeToken.length);
  }

  async fetchArticleHtml(articleUrl) {
    const resolvedUrl = await this.resolveArticleUrl(articleUrl);
    const url = String(resolvedUrl || '').trim();
    if (!url || !url.startsWith('http')) {
      throw new Error('Gecersiz URL');
    }
    if (isBlockedUrl(url)) throw new Error('Engelli yayinci');
    const res = await fetchPage(
      url,
      {
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        dest: 'document',
        mode: 'navigate',
        site: 'cross-site',
      },
      this.getFetchTimeoutMs(url),
    );
    const buf = Buffer.from(await res.arrayBuffer());
    let html = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    const replacementRatio = (html.match(/\uFFFD/g) || []).length / Math.max(html.length, 1);
    if (replacementRatio > 0.001) {
      try {
        html = new TextDecoder('windows-1254', { fatal: false }).decode(buf);
      } catch (_) {
        html = buf.toString('latin1');
      }
    }
    return { html, resolvedUrl: url };
  }

  async fetchArticleImage(articleUrl) {
    const { html } = await this.fetchArticleHtml(articleUrl);
    const imageUrl = extractOgImageFromHtml(html);
    return imageUrl || null;
  }

  extractArticleSlug(articleUrl) {
    try {
      const path = new URL(String(articleUrl || '')).pathname;
      const slug = path.split('/').filter(Boolean).pop() || '';
      return slug.replace(/\.html?$/i, '').toLowerCase();
    } catch (_) {
      return '';
    }
  }

  imageBelongsToArticle(url, slug) {
    if (!slug) return true;
    const u = String(url || '').toLowerCase();
    if (u.includes(slug)) return true;
    const filename = u.split('/').pop().replace(/\.\w+$/, '').replace(/\d+$/, '');
    const slugCore = slug.slice(0, Math.min(slug.length, 24));
    return filename.includes(slugCore);
  }

  filterImagesForArticle(images, articleUrl) {
    const slug = this.extractArticleSlug(articleUrl);
    if (!slug) return images.slice(0, 8);
    const filtered = images.filter((url) => this.imageBelongsToArticle(url, slug));
    if (filtered.length > 0) return filtered.slice(0, 8);
    return images.slice(0, 1);
  }

  isInsideForeignArticleLink($, el, articleSlug) {
    if (!articleSlug) return false;
    const $link = $(el).closest('a[href]');
    if (!$link.length) return false;
    const href = String($link.attr('href') || '').toLowerCase();
    if (!href || href === '#' || href.startsWith('javascript:')) return false;
    if (href.includes(articleSlug)) return false;
    if (/\/[a-z0-9][\w-]{8,}/i.test(href) && !href.includes(articleSlug.slice(0, 16))) {
      return true;
    }
    return false;
  }

  resolveImgSrc($el) {
    const attrs = ['src', 'data-src', 'data-lazy-src', 'data-original', 'data-lazy'];
    for (const attr of attrs) {
      const val = String($el.attr(attr) || '').trim();
      if (!val || val.startsWith('data:')) continue;
      if (val.startsWith('http')) return val;
      if (val.startsWith('//')) return `https:${val}`;
    }
    const srcset = String($el.attr('srcset') || '').trim();
    if (srcset) {
      const best = srcset
        .split(',')
        .map((part) => part.trim().split(/\s+/))
        .filter((parts) => parts[0])
        .sort((a, b) => {
          const wA = parseInt(a[1], 10) || 0;
          const wB = parseInt(b[1], 10) || 0;
          return wB - wA;
        })[0];
      if (best && best[0]) {
        const url = best[0];
        if (url.startsWith('http')) return url;
        if (url.startsWith('//')) return `https:${url}`;
      }
    }
    return null;
  }

  normalizeImageUrlForDedup(url) {
    try {
      const u = new URL(url);
      u.hash = '';
      ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'gclid'].forEach((k) => {
        u.searchParams.delete(k);
      });
      return u.toString().replace(/\/+$/, '');
    } catch (_) {
      return String(url || '').trim();
    }
  }

  isNoiseImageUrl(url) {
    const u = String(url || '').toLowerCase();
    if (!u.startsWith('http')) return true;
    if (/logo|icon|avatar|sprite|favicon|widget|google-news|emoji|badge|pixel|spacer|placeholder|blank\.gif|1x1\.|tracking|doubleclick|googlesyndication|facebook\.com\/tr|gravatar|profile|yazar|author|social|sosyal|share|paylas/i.test(u)) {
      return true;
    }
    if (/\b(related|ilgili|sidebar|banner|reklam|advert|\bads?\b|thumb(?:nail)?|small)\b/i.test(u)) {
      return true;
    }
    // WordPress / CDN kucuk onizleme boyutlari (ilgili haber listelerinde cok yaygin)
    if (/-\d{2,3}x\d{2,3}\.(jpe?g|png|webp|gif)(\?|$)/i.test(u)) {
      return true;
    }
    if (/\/crop\/\d{2,3}x\d{2,3}\//i.test(u)) {
      return true;
    }
    if (/[?&](w|width|h|height)=\d{1,3}(?:&|$)/i.test(u)) {
      return true;
    }
    return false;
  }

  isNoiseImageElement($, el) {
    const $el = $(el);
    const ancestors = $el.parents().addBack();
    const noiseClassRe = /share|sosyal|social|related|ilgili|comment|yorum|sidebar|breadcrumb|tag-list|tags|author|byline|meta|footer|menu|popup|modal|advert|\bads?\b|banner|newsletter|subscribe|widget|toolbar|read-more|next-prev|pagination|cookie|post-info|post-meta|haber-info|haber-meta|stats|tools|other-news|diger-haber|son-haber|editor|muhabir/i;
    for (let i = 0; i < ancestors.length; i++) {
      const node = ancestors.eq(i);
      const cls = String(node.attr('class') || '');
      const id = String(node.attr('id') || '');
      if (noiseClassRe.test(cls) || noiseClassRe.test(id)) return true;
      if (node.is('nav, header, footer, aside, figure figcaption')) return true;
    }
    const width = parseInt($el.attr('width'), 10);
    const height = parseInt($el.attr('height'), 10);
    if ((width > 0 && width < 120) || (height > 0 && height < 120)) return true;
    return false;
  }

  findArticleBodyContainer($) {
    $('script, style, noscript, nav, header, footer, aside, form, iframe, svg').remove();
    const noiseClassRe = /share|sosyal|social|related|ilgili|comment|yorum|sidebar|breadcrumb|tag-list|tags|author|byline|meta|footer|menu|popup|modal|advert|\bads?\b|banner|newsletter|subscribe|widget|toolbar|read-more|next-prev|pagination|cookie|post-info|post-meta|haber-info|haber-meta|stats|tools|other-news|diger-haber|son-haber/i;
    $('[class],[id]').each((_, el) => {
      const $node = $(el);
      const cls = String($node.attr('class') || '');
      const id = String($node.attr('id') || '');
      if (noiseClassRe.test(cls) || noiseClassRe.test(id)) {
        $node.remove();
      }
    });

    const bodySelectors = [
      'div[itemprop="articleBody"]',
      'div[property="articleBody"]',
      '.article-body',
      '.entry-content',
      '.article-content',
      '.post-content',
      '.news-content',
      '.haber-icerik',
      '.haberDetay',
      '.haber-detay',
      '.content-body',
      '.article__body',
      '.article-text',
      '.story-body',
      '.detail-content',
      'article',
      'main',
    ];

    for (const sel of bodySelectors) {
      const $candidate = $(sel).first();
      if ($candidate.length && $candidate.text().trim().length > 100) {
        return $candidate;
      }
    }
    return $('body');
  }

  extractArticleImages(html, articleUrl = '') {
    const MAX_IMAGES = 8;
    const images = [];
    const seen = new Set();
    const slug = this.extractArticleSlug(articleUrl);
    const addImage = ($, el) => {
      if (images.length >= MAX_IMAGES) return;
      if (this.isNoiseImageElement($, el)) return;
      if (this.isInsideForeignArticleLink($, el, slug)) return;
      const src = this.resolveImgSrc($(el));
      if (!src || this.isNoiseImageUrl(src)) return;
      const key = this.normalizeImageUrlForDedup(src);
      if (seen.has(key)) return;
      seen.add(key);
      images.push(src);
    };

    try {
      const $ = cheerio.load(html);

      // 1) Kapak / hero gorseli (icerik metninin ustundeki ana foto)
      const heroSelectors = [
        'article .col-lg-8 .inner img',
        'article .position-relative.d-block img',
        '.detail-photo img',
        '.detail-image img',
        '.post-thumbnail img',
        'article header img',
      ];
      for (const sel of heroSelectors) {
        $(sel).each((_, el) => addImage($, el));
        if (images.length > 0) break;
      }

      // 2) Sadece haber metni alanindaki gorseller (paragraf / figure)
      const contentSelectors = [
        '.article-text p img',
        '.article-text figure img',
        '.entry-content p img',
        '.entry-content figure img',
        '.article-body p img',
        '.article-body figure img',
        '.haber-icerik p img',
        '.haber-detay p img',
        'div[itemprop="articleBody"] p img',
        'div[itemprop="articleBody"] figure img',
        '.post-content p img',
        '.news-content p img',
      ];
      for (const sel of contentSelectors) {
        $(sel).each((_, el) => addImage($, el));
      }
    } catch (e) {
      console.error('[news] Failed to extract article images:', e.message);
    }
    return this.filterImagesForArticle(images, articleUrl);
  }

  async fetchArticleImages(articleUrl) {
    const { html } = await this.fetchArticleHtml(articleUrl);
    const imageUrl = extractOgImageFromHtml(html) || null;
    const bodyImages = this.extractArticleImages(html, articleUrl);
    const images = [];
    if (imageUrl && this.imageBelongsToArticle(imageUrl, this.extractArticleSlug(articleUrl))) {
      images.push(imageUrl);
    } else if (imageUrl && bodyImages.length === 0) {
      images.push(imageUrl);
    }
    for (const src of bodyImages) {
      if (!images.includes(src)) images.push(src);
      if (images.length >= 8) break;
    }

    const sortedImages = this.sortImagesByQuality(images);
    return { imageUrl: sortedImages[0] || imageUrl, images: sortedImages };
  }

  sortImagesByQuality(list = []) {
    const score = (u) => {
      const s = String(u || '').toLowerCase();
      let pts = 100;
      if (s.includes('1280x720') || s.includes('crop/1280') || s.includes('1920x1080')) pts += 300;
      if (s.includes('crop') || s.includes('large') || s.includes('full')) pts += 100;
      if (s.endsWith('.png') || s.endsWith('.webp')) pts += 20;
      if (/-1\.(jpg|jpeg|png|webp)$/i.test(s)) pts -= 200;
      if (/-\d{2,3}x\d{2,3}\./i.test(s)) pts -= 200;
      if (/image-160|thumb|avatar|logo/i.test(s)) pts -= 300;
      return pts;
    };
    return [...list].sort((a, b) => score(b) - score(a));
  }

  async fetchArticleDetails(articleUrl) {
    const { html } = await this.fetchArticleHtml(articleUrl);
    const imageUrl = extractOgImageFromHtml(html) || null;
    const fullText = this.parseArticleHtmlToText(html);
    
    // Tüm resimleri çek ve ana resmi ilk sıraya yerleştir (max 8)
    const bodyImages = this.extractArticleImages(html, articleUrl);
    const slug = this.extractArticleSlug(articleUrl);
    const images = [];
    if (imageUrl && (this.imageBelongsToArticle(imageUrl, slug) || bodyImages.length === 0)) {
      images.push(imageUrl);
    }
    for (const src of bodyImages) {
      if (!images.includes(src)) {
        images.push(src);
      }
      if (images.length >= 8) break;
    }
    
    const sortedImages = this.sortImagesByQuality(images);
    return { fullText, imageUrl: sortedImages[0] || imageUrl, images: sortedImages };
  }

  async fetchArticleFullText(articleUrl) {
    const { html } = await this.fetchArticleHtml(articleUrl);
    return this.parseArticleHtmlToText(html);
  }

  /**
   * Haber içindeki gerçek liste/tabloyu (isim listesi, fiyat tablosu vb.) satırlara çevirir.
   * İlgili haber bağlantıları ve sayfa düzeni için kullanılan tablolarda null döner.
   */
  listElementToText($, el) {
    const clean = (node) => $(node).text().replace(/\s+/g, ' ').trim();
    const isTable = el.tagName === 'table';
    const rows = $(el).find(isTable ? 'tr' : 'li').toArray();
    const lines = rows
      .map((row) => (isTable
        ? $(row).find('th, td').toArray().map(clean).filter((cell) => cell && cell !== ':').join(' · ')
        : clean(row)))
      .filter(Boolean);
    if (lines.length < 2 || lines.some((line) => line.length > 300)) return null;

    const linkLength = $(el).find('a').toArray().reduce((sum, a) => sum + clean(a).length, 0);
    if (linkLength > lines.join('').length / 2) return null;

    if (isTable) return lines.join('\n');
    const ordered = el.tagName === 'ol';
    return lines.map((line, i) => (ordered ? `${i + 1}. ${line}` : `• ${line}`)).join('\n');
  }

  parseArticleHtmlToText(html) {
    try {
      const $ = cheerio.load(html);

      // 1. Gürültü, reklam, menü ve navigasyon elementlerini kaldır
      $(
        'script, style, noscript, nav, header, footer, aside, form, iframe, svg, button, figcaption, ' +
        '.post-flash, .article-source, [id^="ad_"], [class*="advert"], [class*="banner"], ' +
        '[class*="share"], [class*="sosyal"], [class*="social"], [class*="related"], [class*="ilgili"], ' +
        '.breadcrumb, .breadcrumbs, .news-tag, .tags, .etiketler, .social-share, .share-box, .paylas, ' +
        '.one-cikanlar, .trending, .author, .yazar, .comments, .yorumlar, [class*="popular"], ' +
        '[class*="widget"], ul.menu, .nav-menu, [class*="tag-cloud"], [class*="tags-list"], [class*="banner-container"]'
      ).remove();

      // 2. Makale gövde kapsayıcısını bul
      const selectors = [
        '.news-content',                  // TRT Haber
        '.detail-content-body',           // Webtekno
        '[class*="detail-content-body"]',
        '.nd-body',                       // Ensonhaber vb.
        '[property="articleBody"]',
        '[itemprop="articleBody"]',
        '.article-text',                  // Sabır Gazetesi vb.
        '.article-body',
        '.entry-content',
        '.post-content',
        '.haber-icerik',
        '.haberDetay',
        '.haber-detay',
        'article',
        'main',
      ];

      let $container = null;
      for (const sel of selectors) {
        const candidate = $(sel).first();
        if (candidate.length && candidate.text().trim().length > 80) {
          $container = candidate;
          break;
        }
      }

      if (!$container) {
        $container = $('body');
      }

      // 3. Paragrafları ve alt başlıkları temiz bir şekilde topla
      const pElements = $container.find('p');
      const textSelector = pElements.length >= 2 ? 'p' : 'p, h2, h3, h4, blockquote';
      const targetElements = $container.find(`${textSelector}, ol, ul, table`);

      const blocks = [];
      const listElements = new Set();
      let textBlockCount = 0;
      const noiseLineRe = /^(paylaş|paylas|tweet|linkedin|pinterest|telegram|whatsapp|yazdır|yazdir|kopyala|facebook|reddit|önceki|sonraki|paylaşım|yorum|haber merkezi|editör|yayınlanma|güncelleme|reklam|sponsor|abone ol|kategori|etiket|etiketler|tüm hakları saklıdır|copyright|©.*|kaynak\s*:.*|muhabir\s*:.*|içeriği görüntüle.*|https?:\/\/\S+)$/i;

      targetElements.each((_, el) => {
        // Alınmış bir listenin içindeki öğeler ikinci kez eklenmez
        if ($(el).parents().toArray().some((parent) => listElements.has(parent))) return;
        if (['ol', 'ul', 'table'].includes(el.tagName)) {
          const listText = this.listElementToText($, el);
          if (listText) {
            listElements.add(el);
            blocks.push(listText);
          }
          return;
        }
        const text = $(el).text().replace(/\s+/g, ' ').trim();
        if (text.length > 20 && !noiseLineRe.test(text) && !blocks.includes(text)) {
          // Navigasyon veya menü listesi başlıklarını engelle
          if (/^(GÜNDEM|TÜRKİYE|DÜNYA|EKONOMİ|SPOR|YAŞAM|SAĞLIK|KÜLTÜR|SANAT|BİLİM|TEKNOLOJİ|EĞİTİM|SICAK GÜNDEM)\b/i.test(text) && text.length < 60) {
            return;
          }
          blocks.push(text);
          textBlockCount += 1;
        }
      });

      if (textBlockCount > 0) {
        return blocks.join('\n\n');
      }

      return $container.text().replace(/\s+/g, ' ').trim();
    } catch (e) {
      console.error('[news] Cheerio parser failed:', e.message);
      return '';
    }
  }

  /**
   * 14 günden (veya belirtilen günden) eski haberleri veri tabanından ve bellekten temizler.
   */
  async pruneOldNews({ retentionDays = 14 } = {}) {
    const days = Math.max(7, Math.min(30, Number(retentionDays) || 14));
    let deletedCount = 0;

    const pool = getDbPool();
    if (pool) {
      try {
        const res = await pool.query(
          `DELETE FROM news_items 
           WHERE created_at < NOW() - ($1 || ' days')::interval`,
          [days]
        );
        deletedCount = res.rowCount || 0;
        if (deletedCount > 0) {
          console.log(`[news] Eski haber temizliği: ${days} günden eski ${deletedCount} haber veritabanından silindi.`);
        }

        // Türkiye haberleri yalnızca 30 saat kalır (günlük taze kalır)
        const trRes = await pool.query(
          `DELETE FROM news_items 
           WHERE category = 'Türkiye' AND created_at < NOW() - INTERVAL '30 hours'`
        );
        if (trRes.rowCount > 0) {
          console.log(`[news] Eski Türkiye haber temizliği: 30 saatten eski ${trRes.rowCount} ulusal haber veritabanından silindi.`);
        }
      } catch (e) {
        console.warn('[news] pruneOldNews direct PG error:', e.message);
      }
    } else {
      try {
        const { requireSupabaseAdmin } = require('../utils/supabaseAdmin');
        const db = requireSupabaseAdmin();
        const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        const { count } = await db.from('news_items').delete({ count: 'exact' }).lt('created_at', cutoff);
        deletedCount = count || 0;
        if (deletedCount > 0) {
          console.log(`[news] Eski haber temizliği: Supabase üzerinden ${deletedCount} haber silindi.`);
        }

        // Supabase yedek temizlik: 30 saatten eski Türkiye haberleri
        const turkeyCutoff = new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString();
        const { count: trCount } = await db.from('news_items').delete({ count: 'exact' }).eq('category', 'Türkiye').lt('created_at', turkeyCutoff);
        if (trCount > 0) {
          console.log(`[news] Eski Türkiye haber temizliği: Supabase üzerinden ${trCount} ulusal haber silindi.`);
        }
      } catch (e) {
        console.warn('[news] pruneOldNews Supabase error:', e.message);
      }
    }

    // Bellek cache'ini de sınırla (en fazla 150 haber ve 14 günden yeni olanlar)
    try {
      const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
      if (Array.isArray(this.cache.items) && this.cache.items.length > 0) {
        this.cache.items = this.cache.items.filter((item) => {
          const t = new Date(item.createdAt || 0).getTime();
          return !Number.isFinite(t) || t >= cutoffMs;
        }).slice(0, 150);
      }
    } catch (_) {}

    return deletedCount;
  }
}

module.exports = new NewsService();

