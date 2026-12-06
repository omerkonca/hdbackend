const cheerio = require('cheerio');
const config = require('../config');
const { getTagValue, stripHtml, extractImageUrlFromHtml, fetchWithTimeout } = require('../utils/helpers');
const fileService = require('./fileService');

class EventService {
  constructor() {
    this.cache = {
      fetchedAt: 0,
      items: [],
    };
    this.CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour (full server)
    this.CITIES = ['Osmaniye', 'Adana', 'Hatay', 'Gaziantep', 'Kahramanmaraş', 'Mersin'];
    this.resetBubiletStats();
  }

  /** Son taramanın özeti: admin "Etkinlikleri yenile" yanıtında görünür. */
  resetBubiletStats() {
    this.lastBubiletStats = { at: null, pages: 0, okPages: 0, statuses: {}, errors: [], events: 0, usedCache: false };
  }

  getCacheTtlMs() {
    if (config.RUNTIME?.LIGHT_BACKGROUND_JOBS) {
      return 30 * 60 * 1000; // Render: 30 dk
    }
    return this.CACHE_TTL_MS;
  }

  invalidateCache() {
    this.cache = { fetchedAt: 0, items: [] };
  }

  normalizeEventImageUrl(url, maxWidth = 480) {
    let u = String(url || '').trim();
    if (!u) return u;
    if (u.startsWith('//')) u = `https:${u}`;
    if (u.startsWith('/')) u = `https://www.bubilet.com.tr${u}`;
    if (u.includes('cdn.bubilet.com.tr/cdn-cgi/image/')) {
      return u.replace(/width=\d+/, `width=${maxWidth}`);
    }
    if (u.includes('images.unsplash.com') && !/[?&]w=/.test(u)) {
      return `${u}${u.includes('?') ? '&' : '?'}w=${maxWidth}&q=80&auto=format`;
    }
    return u;
  }

  extractBubiletImageUrl($el) {
    const img = $el.find('img').first();
    const direct =
      img.attr('src') ||
      img.attr('data-src') ||
      img.attr('data-nimg') ||
      '';
    if (direct && !direct.startsWith('data:')) {
      return this.normalizeEventImageUrl(direct);
    }

    const srcset = img.attr('srcset') || $el.find('source').attr('srcset') || '';
    const first = String(srcset).split(',')[0]?.trim().split(/\s+/)[0] || '';
    return first ? this.normalizeEventImageUrl(first) : '';
  }

  parseBubiletDate(dateText) {
    if (!dateText) return null;
    const parts = String(dateText).trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2) return null;

    const day = parseInt(parts[0], 10);
    if (!Number.isFinite(day) || day < 1 || day > 31) return null;

    // Önce Türkçe harfleri çevir, sonra temizle: tersi "Aralık"ı "aralk" yapıp
    // Aralık/Şubat/Mayıs/Ağustos/Eylül/Kasım etkinliklerini düşürüyordu.
    const monthKey = parts[1]
      .toLocaleLowerCase('tr-TR')
      .replace(/ı/g, 'i')
      .replace(/ğ/g, 'g')
      .replace(/ü/g, 'u')
      .replace(/ş/g, 's')
      .replace(/ö/g, 'o')
      .replace(/ç/g, 'c')
      .replace(/[^a-z0-9]/g, '');
    const months = {
      ocak: 0, subat: 1, mart: 2, nisan: 3, mayis: 4, haziran: 5,
      temmuz: 6, agustos: 7, eylul: 8, ekim: 9, kasim: 10, aralik: 11,
    };
    const month = months[monthKey];
    if (month === undefined) return null;

    let hour = 21;
    let minute = 0;
    // "15:30, 20:30" gibi çok seanslı kartlarda ilk seans
    const timePart = parts.map((p) => p.replace(/[^\d:]/g, '')).find((p) => /^\d{1,2}:\d{2}$/.test(p));
    if (timePart) {
      const [h, m] = timePart.split(':').map((n) => parseInt(n, 10));
      if (Number.isFinite(h)) hour = h;
      if (Number.isFinite(m)) minute = m;
    }

    const now = new Date();
    let year = now.getFullYear();
    let eventDate = new Date(year, month, day, hour, minute);
    const staleMs = 45 * 24 * 60 * 60 * 1000;
    if (eventDate.getTime() < now.getTime() - staleMs) {
      eventDate = new Date(year + 1, month, day, hour, minute);
    }
    return eventDate;
  }

  normalizeCustomEvents(raw = []) {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((e) => e && typeof e === 'object' && String(e.title || '').trim())
      .map((e, index) => ({
        id: String(e.id || `custom-${index + 1}`),
        title: String(e.title || '').trim(),
        category: String(e.category || 'Etkinlik').trim(),
        city: String(e.city || 'Osmaniye').trim(),
        district: String(e.district || 'Merkez').trim(),
        location: String(e.location || e.district || 'Merkez').trim(),
        date: e.date ? new Date(e.date).toISOString() : new Date().toISOString(),
        imageUrl: this.normalizeEventImageUrl(
          String(e.imageUrl || this.getImageForCategory(e.category || '')),
        ),
        price: String(e.price || 'Ücretsiz').trim(),
        link: String(e.link || '').trim(),
        source: String(e.source || 'Yönetici').trim(),
      }));
  }

  /**
   * Bubilet kartından bilet fiyatını çıkarır.
   * Fiyat rakamları iç içe span'lere bölünmüş olabilir ve kartta saat ("17:30")
   * gibi başka sayılar da var; tüm metni birleştirmek "17:30"+"1000₺" ->
   * "301000₺" gibi hatalı değerler üretiyordu. Bu yüzden her öğenin metnine
   * ayrı bakıp yalnızca tamamı fiyat olan öğeleri kabul ediyoruz. İndirimli
   * kartlarda eski ve yeni fiyat birlikte durduğu için en düşüğü seçiyoruz.
   */
  extractBubiletPrice($, card) {
    const amounts = [];
    $(card).find('.date-price-trigger, span, p').each((_, el) => {
      const txt = $(el).text().replace(/\s+/g, ' ').trim();
      const m = txt.match(/^(?:₺\s*)?(\d{1,3}(?:\.\d{3})*|\d+)(?:,(\d{1,2}))?\s*(?:₺|TL)$/i);
      if (!m) return;
      const value = Number(m[1].replace(/\./g, '')) + (m[2] ? Number(`0.${m[2]}`) : 0);
      if (value > 0 && value < 100000) amounts.push(value);
    });
    if (amounts.length === 0) return 'Biletli';
    const min = Math.min(...amounts);
    const formatted = min.toLocaleString('tr-TR', {
      minimumFractionDigits: Number.isInteger(min) ? 0 : 2,
      maximumFractionDigits: 2,
    });
    return `${formatted} ₺`;
  }

  dropNationalPromos(events) {
    const keyOf = (e) => `${String(e.title || '').trim().toLowerCase()}|${String(e.location || '').trim().toLowerCase()}`;
    const cities = new Map();
    for (const e of events) {
      const k = keyOf(e);
      if (!cities.has(k)) cities.set(k, new Set());
      cities.get(k).add(e.city);
    }
    return events.filter((e) => cities.get(keyOf(e)).size < 3);
  }

  async scrapeBubiletEvents(cityName) {
    const slug = cityName.toLowerCase()
      .replace(/ı/g, 'i')
      .replace(/ğ/g, 'g')
      .replace(/ü/g, 'u')
      .replace(/ş/g, 's')
      .replace(/ö/g, 'o')
      .replace(/ç/g, 'c');

    const urls = [
      `https://www.bubilet.com.tr/${slug}`,
      `https://www.bubilet.com.tr/${slug}/etiket/konser`,
      `https://www.bubilet.com.tr/${slug}/etiket/tiyatro`,
      `https://www.bubilet.com.tr/${slug}/etiket/stand-up`
    ];

    const allEvents = [];
    const seenUrls = new Set();

    for (const url of urls) {
      try {
        // Sayfa ~600 KB; Render'da 6 sn yetmeyip boş dönüyordu.
        const response = await fetchWithTimeout(url, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'tr-TR,tr;q=0.9'
          }
        }, 20000);
        this.lastBubiletStats.pages++;
        if (!response.ok) {
          this.lastBubiletStats.statuses[response.status] = (this.lastBubiletStats.statuses[response.status] || 0) + 1;
          continue;
        }
        this.lastBubiletStats.okPages++;

        const html = await response.text();
        const $ = cheerio.load(html);

        $('div[data-event-card-kind="grid"], div.relative.flex.flex-col.h-full.w-full, a.group.flex.h-full.flex-col').each((i, card) => {
          const title = $(card).find('h3').first().text().trim();
          const linkEl = $(card).find('a[href*="/etkinlik/"]').first();
          const href = linkEl.attr('href') || (card.name === 'a' ? $(card).attr('href') : '');
          if (!title || !href || seenUrls.has(href)) return;

          let location = $(card).find('a[href*="/mekan/"]').first().text().trim();
          if (!location) {
            location = $(card).find('p').first().text().trim();
          }

          let dateText = $(card).find('.date-price-trigger p').first().text().trim();
          if (!dateText) {
            $(card).find('p').each((_, p) => {
              const txt = $(p).text().trim();
              if (/(ocak|şubat|subat|mart|nisan|mayıs|mayis|haziran|temmuz|ağustos|agustos|eylül|eylul|ekim|kasım|kasim|aralık|aralik)/i.test(txt)) {
                dateText = txt;
              }
            });
          }

          const eventDate = this.parseBubiletDate(dateText);
          if (!eventDate) return;

          let imageUrl = '';
          const img = $(card).find('img').first();
          const src = img.attr('src') || img.attr('data-src') || '';
          if (src && src.startsWith('http')) {
            imageUrl = src;
          } else {
            const srcset = img.attr('srcset') || '';
            const matches = srcset.match(/https?:\/\/[^\s,]+/g);
            if (matches && matches.length > 0) {
              imageUrl = matches[matches.length - 1];
            }
          }
          if (!imageUrl && src) {
            imageUrl = src.startsWith('//') ? 'https:' + src : (src.startsWith('/') ? 'https://www.bubilet.com.tr' + src : src);
          }

          const price = this.extractBubiletPrice($, card);

          const hrefSlug = href.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 48) || `evt-${Date.now()}-${i}`;

          seenUrls.add(href);
          allEvents.push({
            id: `bubilet-${slug}-${hrefSlug}`,
            title,
            category: this.inferCategory(title),
            city: cityName,
            district: location.split(',')[0].trim() || 'Merkez',
            location: location || cityName,
            date: eventDate.toISOString(),
            imageUrl: this.normalizeEventImageUrl(imageUrl || this.getImageForCategory(this.inferCategory(title))),
            price,
            link: href.startsWith('http') ? href : 'https://www.bubilet.com.tr' + href,
            source: 'Bubilet'
          });
        });
      } catch (error) {
        console.warn(`[EventService] Error fetching ${url}:`, error.message);
        if (this.lastBubiletStats.errors.length < 5) {
          this.lastBubiletStats.errors.push(`${url.replace('https://www.bubilet.com.tr/', '')}: ${error.name === 'AbortError' ? 'zaman aşımı' : error.message}`);
        }
      }
    }

    return allEvents;
  }

  async scrapeGoogleNewsEvents(cityName) {
    const query = encodeURIComponent(`${cityName} konser etkinlik festival 2026`);
    const url = `https://news.google.com/rss/search?q=${query}&hl=tr&gl=TR&ceid=TR:tr`;
    
    try {
      const response = await fetchWithTimeout(url);
      if (!response.ok) return [];

      const xml = await response.text();
      const itemBlocks = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
      
      return itemBlocks.map((item, index) => {
        const title = getTagValue(item, 'title');
        const link = getTagValue(item, 'link');
        const pubDate = getTagValue(item, 'pubDate');
        const imageUrl = extractImageUrlFromHtml(getTagValue(item, 'description'));

        return {
          id: `news-event-${cityName}-${index}-${Date.now()}`,
          title: title.split(' - ')[0],
          category: this.inferCategory(title),
          city: cityName,
          district: 'Merkez',
          location: cityName,
          date: new Date(pubDate).toISOString(),
          imageUrl: this.normalizeEventImageUrl(
            imageUrl || 'https://images.unsplash.com/photo-1501281668745-f7f57925c3b4',
          ),
          price: 'Biletli',
          link,
          source: 'Haber Kaynağı'
        };
      });
    } catch (error) {
      console.error(`[EventService] Error scraping news for ${cityName}:`, error.message);
      return [];
    }
  }

  async scrapeDuziciLocalEvents() {
    try {
      const BASE = 'https://www.duzici.bel.tr';
      const response = await fetchWithTimeout(`${BASE}/duyurular`, {
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123 Safari/537.36',
        },
      });
      if (!response.ok) return [];
      const html = await response.text();
      const $ = cheerio.load(html);
      const events = [];

      $('a[href*="/duyurular/"]').each((i, el) => {
        const title = $(el).text().trim();
        if (/konser|şenlik|festival|tiyatro|turnuva|sergi|gösteri|kutlama|etkinlik|yarışma|sinema|fuar/i.test(title)) {
          const href = $(el).attr('href') || '';
          const fullLink = href.startsWith('http') ? href : `${BASE}${href}`;
          events.push({
            id: `duzici-bel-${i}-${Date.now()}`,
            title,
            category: this.inferCategory(title),
            city: 'Osmaniye',
            district: 'Düziçi',
            location: 'Düziçi İlçe Merkezi',
            date: new Date().toISOString(),
            imageUrl: this.normalizeEventImageUrl(this.getImageForEvent(title, this.inferCategory(title), i)),
            price: 'Ücretsiz',
            link: fullLink,
            source: 'Düziçi Belediyesi',
          });
        }
      });
      return events;
    } catch (_) {
      return [];
    }
  }

  inferCategory(title) {
    const t = title.toLowerCase();
    if (t.includes('konser') || t.includes('festival')) return 'Konser';
    if (t.includes('tiyatro') || t.includes('oyun')) return 'Tiyatro';
    if (t.includes('sergi')) return 'Sergi';
    return 'Kültür & Sanat';
  }

  async getEvents({ forceRefresh = false } = {}) {
    const now = Date.now();
    const ttl = this.getCacheTtlMs();
    const isFresh = now - this.cache.fetchedAt < ttl;

    if (!forceRefresh && isFresh && this.cache.items.length > 0) {
      return this.cache.items;
    }

    try {
      console.log('[EventService] Refreshing events from sources...');
      const newsEvents = [];
      let bubiletEvents = [];
      this.resetBubiletStats();
      this.lastBubiletStats.at = new Date().toISOString();

      // Düziçi yerel etkinlikleri
      try {
        const localItems = await this.scrapeDuziciLocalEvents();
        if (localItems.length > 0) {
          newsEvents.push(...localItems);
        }
      } catch (_) {}

      for (const city of this.CITIES) {
        try {
          // News scraper
          const items = await this.scrapeGoogleNewsEvents(city);
          newsEvents.push(...items.slice(0, 5));

          // Bubilet scraper
          const bItems = await this.scrapeBubiletEvents(city);
          bubiletEvents.push(...bItems);
        } catch (cityErr) {
          console.warn(`[EventService] Skipping city ${city} due to error:`, cityErr.message);
        }
      }

      // Bubilet her şehir sayfasına ulusal/yurt dışı tanıtımlar da koyuyor
      // (ör. Üsküp'teki bir konser). Aynı etkinlik aynı mekanla 3+ şehirde
      // çıkıyorsa yerel değildir; turnelerde mekan şehre göre değiştiği için
      // gerçek bölge etkinlikleri bu filtreye takılmaz.
      bubiletEvents = this.dropNationalPromos(bubiletEvents);
      this.lastBubiletStats.events = bubiletEvents.length;

      // Save scraped Bubilet events to DB cache if we successfully found any
      if (bubiletEvents.length > 0) {
        try {
          const content = await fileService.readCityContent();
          if (JSON.stringify(content.scrapedEvents || []) !== JSON.stringify(bubiletEvents)) {
            content.scrapedEvents = bubiletEvents;
            await fileService.writeCityContent(content, { automated: true });
            console.log('[EventService] Scraped Bubilet events changed; saved.');
          }
        } catch (dbErr) {
          console.warn('[EventService] Failed to write scraped events to database:', dbErr.message);
        }
      } else {
        // If scrape returned 0 events (e.g. blocked by Cloudflare), fall back to DB cache
        try {
          const content = await fileService.readCityContent();
          if (content && Array.isArray(content.scrapedEvents) && content.scrapedEvents.length > 0) {
            const nowTime = new Date();
            const cachedFuture = content.scrapedEvents.filter(e => new Date(e.date) >= nowTime);
            bubiletEvents.push(...cachedFuture);
            this.lastBubiletStats.usedCache = true;
            console.log(`[EventService] Loaded ${cachedFuture.length} cached Bubilet events from database.`);
          }
        } catch (dbErr) {
          console.error('[EventService] Failed to read cached events from database:', dbErr.message);
        }
      }

      let manualEvents = [];
      try {
        const content = await fileService.readCityContent();
        if (content && Array.isArray(content.customEvents) && content.customEvents.length > 0) {
          manualEvents = this.normalizeCustomEvents(content.customEvents);
        } else {
          manualEvents = this.getManualEvents();
        }
      } catch (err) {
        console.error('[EventService] Error loading custom events:', err.message);
        manualEvents = this.getManualEvents();
      }
      const allItems = [...manualEvents, ...bubiletEvents, ...newsEvents];

      const seen = new Set();
      const uniqueItems = allItems.filter(e => {
        const normalizedTitle = e.title.toLowerCase()
          .replace(/konseri/gi, '')
          .replace(/etkinliği/gi, '')
          .trim();
        const key = `${normalizedTitle}-${e.city}-${new Date(e.date).getDate()}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      uniqueItems.sort((a, b) => new Date(a.date) - new Date(b.date));

      // Biten etkinlikleri gönderme (admin listesinde kalmış eski kopyalar dahil);
      // tarihi okunamayanlar korunur. Gün sonuna kadar o günün etkinliği görünür.
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      const upcoming = uniqueItems.filter((e) => {
        const t = new Date(e.date).getTime();
        return !Number.isFinite(t) || t >= startOfToday.getTime() - 3 * 60 * 60 * 1000;
      });
      uniqueItems.length = 0;
      uniqueItems.push(...upcoming);

      this.cache = {
        fetchedAt: now,
        items: uniqueItems,
      };
      return uniqueItems;
    } catch (error) {
      console.error('❌ EventService global error:', error.message);
      // Fallback: Just return manual events if everything else fails
      return this.getManualEvents();
    }
  }

  getManualEvents() {
    const events = [];
    
    // AĞUSTOS 2026
    const augustEvents = [
      { city: 'Osmaniye', title: 'Düziçi Yöresel Ürünler Pazarı', cat: 'Festival', date: '2026-08-01T09:00:00Z', loc: 'Belediye Meydanı' },
      { city: 'Osmaniye', title: 'Osmaniye Doğa Yürüyüşü', cat: 'Spor', date: '2026-08-01T08:00:00Z', loc: 'Zorkun Yaylası' },
      { city: 'Adana', title: 'Madrigal Konseri', cat: 'Konser', date: '2026-08-01T21:00:00Z', loc: '01 Burda PGM' },
      { city: 'Adana', title: 'Gökhan Türkmen Konseri', cat: 'Konser', date: '2026-08-08T21:00:00Z', loc: '01 Burda PGM' },
      { city: 'Gaziantep', title: 'Duman Konseri', cat: 'Konser', date: '2026-08-13T21:00:00Z', loc: 'GAÜN Mavera KSM' },
      { city: 'Adana', title: 'Duman Konseri', cat: 'Konser', date: '2026-08-14T21:00:00Z', loc: 'Çukurova Üniv. Açıkhava' },
      { city: 'Hatay', title: 'Madrigal Konseri', cat: 'Konser', date: '2026-08-03T21:00:00Z', loc: 'Hatay Kalyon Live' },
      { city: 'Kahramanmaraş', title: 'Maraş Kültür Buluşması', cat: 'Kültür & Sanat', date: '2026-08-02T10:00:00Z', loc: 'Valilik Meydanı' },
      { city: 'Gaziantep', title: 'Antep Gastronomi Günü', cat: 'Festival', date: '2026-08-04T11:00:00Z', loc: 'Festival Park' },
      { city: 'Kahramanmaraş', title: 'Maraş Dondurma Festivali', cat: 'Festival', date: '2026-08-12T10:00:00Z', loc: 'Müftülük Meydanı' },
      { city: 'Osmaniye', title: 'Hastalık Hastası - Tiyatro', cat: 'Tiyatro', date: '2026-08-15T20:00:00Z', loc: 'Cebelibereket KM' },
      { city: 'Adana', title: 'Duman Konseri', cat: 'Konser', date: '2026-08-18T21:00:00Z', loc: 'Çukurova Açıkhava' },
      { city: 'Gaziantep', title: 'Zeynep Bastık', cat: 'Konser', date: '2026-08-22T21:00:00Z', loc: 'Festival Park' },
      { city: 'Adana', title: 'Adana Lezzet Festivali', cat: 'Festival', date: '2026-08-25T11:00:00Z', loc: 'Merkez Park' },
      { city: 'Osmaniye', title: 'Korkut Ata Bahar Şenliği', cat: 'Festival', date: '2026-08-28T14:00:00Z', loc: 'OKÜ Kampüsü' },
      { city: 'Kahramanmaraş', title: 'Edeler Buluşması', cat: 'Kültür & Sanat', date: '2026-08-30T18:00:00Z', loc: 'KAFUM' },
    ];

    // EYLÜL 2026
    const septemberEvents = [
      { city: 'Adana', title: 'Sertab Erener', cat: 'Konser', date: '2026-09-03T21:00:00Z', loc: '01 Burda PGM' },
      { city: 'Gaziantep', title: 'Cem Adrian', cat: 'Konser', date: '2026-09-05T21:00:00Z', loc: 'GAÜN Mavera' },
      { city: 'Hatay', title: 'İskenderun Deniz Festivali', cat: 'Festival', date: '2026-09-10T10:00:00Z', loc: 'Sahil Şeridi' },
      { city: 'Osmaniye', title: 'Yaz Sinemaları: Eşkıya', cat: 'Kültür & Sanat', date: '2026-09-12T20:30:00Z', loc: 'Masal Park' },
      { city: 'Adana', title: 'Adamlar Konseri', cat: 'Konser', date: '2026-09-15T21:00:00Z', loc: 'Hayal Kahvesi' },
      { city: 'Gaziantep', title: 'Sunay Akın Anlatısı', cat: 'Kültür & Sanat', date: '2026-09-18T20:00:00Z', loc: 'Şahinbey KM' },
      { city: 'Kahramanmaraş', title: 'Göksun Yayla Şenlikleri', cat: 'Festival', date: '2026-09-20T11:00:00Z', loc: 'Göksun Meydanı' },
      { city: 'Hatay', title: 'Karsu Konseri', cat: 'Konser', date: '2026-09-25T21:00:00Z', loc: 'Expo Antakya' },
      { city: 'Osmaniye', title: 'Voleybol Turnuvası Finali', cat: 'Spor', date: '2026-09-28T19:00:00Z', loc: 'Tosyalı Spor Kompleksi' },
    ];

    // EKİM 2026
    const octoberEvents = [
      { city: 'Adana', title: 'Yüzyüzeyken Konuşuruz', cat: 'Konser', date: '2026-10-02T21:00:00Z', loc: 'Çukurova Açıkhava' },
      { city: 'Gaziantep', title: 'GastroAntep Çocuk Atölyesi', cat: 'Kültür & Sanat', date: '2026-10-05T14:00:00Z', loc: 'Mutfak Sanatları Merkezi' },
      { city: 'Osmaniye', title: 'Zorkun Yaylası Şenlikleri', cat: 'Festival', date: '2026-10-10T10:00:00Z', loc: 'Zorkun Yaylası' },
      { city: 'Hatay', title: 'Mabel Matiz', cat: 'Konser', date: '2026-10-15T21:00:00Z', loc: 'İskenderun Açıkhava' },
      { city: 'Kahramanmaraş', title: 'Afşin Eshab-ı Kehf Etkinlikleri', cat: 'Festival', date: '2026-10-20T10:00:00Z', loc: 'Afşin' },
      { city: 'Adana', title: 'Yaz Konserleri: Fatma Turgut', cat: 'Konser', date: '2026-10-25T21:00:00Z', loc: 'Merkez Park' },
    ];

    const novemberEvents = [
      { city: 'Adana', title: 'Adana Kültür Yolu Festivali: Sagopa Kajmer', cat: 'Konser', date: '2026-11-07T21:00:00Z', loc: 'Merkez Park Ana Sahne' },
      { city: 'Adana', title: 'Adana Kültür Yolu Festivali: Ahmet Şafak', cat: 'Konser', date: '2026-11-08T21:00:00Z', loc: 'Merkez Park Ana Sahne' },
      { city: 'Adana', title: 'Adana Kültür Yolu Festivali: Sefo', cat: 'Konser', date: '2026-11-09T21:00:00Z', loc: 'Merkez Park Ana Sahne' },
      { city: 'Adana', title: "10 Kasım Atatürk'ü Anma Özel Senfoni Konseri", cat: 'Konser', date: '2026-11-10T20:00:00Z', loc: '01 Burda PGM Sahnesi' },
      { city: 'Adana', title: 'Adana Kültür Yolu Festivali: Serkan Kaya', cat: 'Konser', date: '2026-11-11T21:00:00Z', loc: 'Merkez Park Ana Sahne' },
      { city: 'Adana', title: 'Adana Kültür Yolu Festivali: Simge', cat: 'Konser', date: '2026-11-12T21:00:00Z', loc: 'Merkez Park Ana Sahne' },
      { city: 'Adana', title: 'Adana Kültür Yolu Festivali: Ebru Yaşar', cat: 'Konser', date: '2026-11-13T21:00:00Z', loc: 'Merkez Park Ana Sahne' },
      { city: 'Adana', title: 'Adana Kültür Yolu Festivali: Demet Akalın', cat: 'Konser', date: '2026-11-14T21:00:00Z', loc: 'Merkez Park Ana Sahne' },
      { city: 'Adana', title: 'Adana Kültür Yolu Festivali: Murat Boz - Kapanış Konseri', cat: 'Konser', date: '2026-11-15T21:00:00Z', loc: 'Merkez Park Ana Sahne' },
    ];

    const all = [...augustEvents, ...septemberEvents, ...octoberEvents, ...novemberEvents];
    
    return all.map((e, i) => ({
      id: `manual-seed-${e.city.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${i}`,
      title: e.title,
      category: e.cat,
      city: e.city,
      district: 'Merkez',
      location: e.loc,
      date: e.date,
      imageUrl: this.normalizeEventImageUrl(this.getImageForEvent(e.title, e.cat, i)),
      price: e.cat === 'Festival' || e.cat === 'Kültür & Sanat' ? 'Ücretsiz' : '450 TL',
      link: 'https://www.biletix.com',
      source: 'Küratör'
    }));
  }

  getImageForEvent(title = '', cat = '', index = 0) {
    const t = title.toLowerCase();
    // Kültür Yolu & Gerçek Sanatçı Portreleri (Deezer CDN)
    if (t.includes('sagopa')) return 'https://cdn-images.dzcdn.net/images/artist/861348e7f8b6d93d3e2fff5ea6df2dcd/1000x1000-000000-80-0-0.jpg';
    if (t.includes('sefo')) return 'https://cdn-images.dzcdn.net/images/artist/b0154dcf6895bb174cc2ba061f20481c/1000x1000-000000-80-0-0.jpg';
    if (t.includes('simge')) return 'https://cdn-images.dzcdn.net/images/artist/447ea3938718f0cd3e9c89df7108384a/1000x1000-000000-80-0-0.jpg';
    if (t.includes('murat boz')) return 'https://cdn-images.dzcdn.net/images/artist/0e7e78c2174d6fc9ec72626f87142383/1000x1000-000000-80-0-0.jpg';
    if (t.includes('ebru yaşar') || t.includes('ebru yasar')) return 'https://cdn-images.dzcdn.net/images/artist/cd56aa712d6acbcd6cff8b9bd4fbf0d1/1000x1000-000000-80-0-0.jpg';
    if (t.includes('demet akalın') || t.includes('demet akalin')) return 'https://cdn-images.dzcdn.net/images/artist/ebab8e6c7363af438d3f06036884dd66/1000x1000-000000-80-0-0.jpg';
    if (t.includes('serkan kaya')) return 'https://cdn-images.dzcdn.net/images/artist/c43d3699dfa50df42d94046db842a61b/1000x1000-000000-80-0-0.jpg';
    if (t.includes('ahmet şafak') || t.includes('ahmet safak')) return 'https://cdn-images.dzcdn.net/images/artist/ba6f1e389ca36222103e6de126e50ac5/1000x1000-000000-80-0-0.jpg';
    if (t.includes('madrigal')) return 'https://cdn-images.dzcdn.net/images/artist/8705441c2e05aef465c76186af096845/1000x1000-000000-80-0-0.jpg';
    if (t.includes('gökhan türkmen') || t.includes('gokhan turkmen')) return 'https://cdn-images.dzcdn.net/images/artist/637222df104c0fa3b1bf4ae6f9797aea/1000x1000-000000-80-0-0.jpg';
    if (t.includes('duman')) return 'https://cdn-images.dzcdn.net/images/artist/420bd789cacec4d562f981f6eae6c76e/1000x1000-000000-80-0-0.jpg';
    if (t.includes('zeynep bastık') || t.includes('zeynep bastik')) return 'https://cdn-images.dzcdn.net/images/artist/641b9164594081e14059fdf87404eb8d/1000x1000-000000-80-0-0.jpg';
    if (t.includes('sertab')) return 'https://cdn-images.dzcdn.net/images/artist/27bd9f43e71221d9ec1ad16cd0e0aa18/1000x1000-000000-80-0-0.jpg';
    if (t.includes('cem adrian')) return 'https://cdn-images.dzcdn.net/images/artist/eb3231ea3ca901fbd90cf6e4f17a18f3/1000x1000-000000-80-0-0.jpg';
    if (t.includes('adamlar')) return 'https://cdn-images.dzcdn.net/images/artist/80cc98a7616cdede86fb44304a106bde/1000x1000-000000-80-0-0.jpg';
    if (t.includes('karsu')) return 'https://cdn-images.dzcdn.net/images/artist/505b6e71728a2e75ec54a254733223b2/1000x1000-000000-80-0-0.jpg';
    if (t.includes('yüzyüzeyken') || t.includes('yuzyuzeyken')) return 'https://cdn-images.dzcdn.net/images/artist/5aae600b68638b1c1b045ea15c7a7bcf/1000x1000-000000-80-0-0.jpg';
    if (t.includes('mabel matiz')) return 'https://cdn-images.dzcdn.net/images/artist/200a518f2a5b6e5c3f215111275bac10/1000x1000-000000-80-0-0.jpg';
    if (t.includes('fatma turgut')) return 'https://cdn-images.dzcdn.net/images/artist/6cd73b1a945efdc107480ca72fd30bc9/1000x1000-000000-80-0-0.jpg';
    if (t.includes('senfoni') || t.includes('atatürk')) return 'https://images.unsplash.com/photo-1465847899084-d164df4dedc6?w=800&q=80';
    if (t.includes('kültür yolu') || t.includes('kultur yolu')) return 'https://images.unsplash.com/photo-1533174072545-7a4b6ad7a6c3?w=800&q=80';

    
    // Spesifik Etkinlik & Sanatçı Eşleşmeleri
    if (t.includes('lezzet festival') || t.includes('gastronomi') || t.includes('yöresel')) {
      return 'https://images.unsplash.com/photo-1555939594-58d7cb561ad1?w=600&q=80';
    }
    if (t.includes('korkut ata') || t.includes('bahar şenli')) {
      return 'https://images.unsplash.com/photo-1492684223066-81342ee5ff30?w=600&q=80';
    }
    if (t.includes('doğa yürüyüş') || t.includes('yayla') || t.includes('zorkun')) {
      return 'https://images.unsplash.com/photo-1464822759023-fed622ff2c3b?w=600&q=80';
    }
    if (t.includes('duman') || t.includes('adamlar') || t.includes('yüzyüzeyken')) {
      return 'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?w=600&q=80';
    }
    if (t.includes('madrigal') || t.includes('gökhan türkmen')) {
      return 'https://images.unsplash.com/photo-1516450360452-9312f5e86fc7?w=600&q=80';
    }
    if (t.includes('zeynep bastık') || t.includes('fatma turgut') || t.includes('sertab')) {
      return 'https://images.unsplash.com/photo-1508700115892-45ecd05ae2ad?w=600&q=80';
    }
    if (t.includes('cem adrian') || t.includes('mabel matiz') || t.includes('karsu')) {
      return 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=600&q=80';
    }
    if (t.includes('dondurma')) {
      return 'https://images.unsplash.com/photo-1501443762994-82bd5dace89a?w=600&q=80';
    }
    if (t.includes('tiyatro') || t.includes('hastalık hastası') || t.includes('oyun') || t.includes('stand up')) {
      return 'https://images.unsplash.com/photo-1507676184212-d03ab07a01bf?w=600&q=80';
    }
    if (t.includes('sinema') || t.includes('eşkıya') || t.includes('film')) {
      return 'https://images.unsplash.com/photo-1489599849927-2ee91cede3ba?w=600&q=80';
    }
    if (t.includes('voleybol') || t.includes('spor') || t.includes('maraton') || t.includes('koşu')) {
      return 'https://images.unsplash.com/photo-1612872087720-bb876e2e67d1?w=600&q=80';
    }
    if (t.includes('edeler') || t.includes('kültür') || t.includes('buluşma') || t.includes('sunay akın')) {
      return 'https://images.unsplash.com/photo-1495446815901-a7297e633e8d?w=600&q=80';
    }
    if (t.includes('deniz festival') || t.includes('iskenderun') || t.includes('sahil')) {
      return 'https://images.unsplash.com/photo-1507525428034-b723cf961d3e?w=600&q=80';
    }
    if (t.includes('çocuk') || t.includes('atölye')) {
      return 'https://images.unsplash.com/photo-1502086223501-7ea6ecd79368?w=600&q=80';
    }

    // Kategoriye Göre Çeşitlendirilmiş Görsel Havuzu
    const concertPool = [
      'https://images.unsplash.com/photo-1540039155733-5bb30b53aa14?w=600&q=80',
      'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?w=600&q=80',
      'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=600&q=80',
      'https://images.unsplash.com/photo-1501386761578-eac5c94b800a?w=600&q=80',
    ];
    const festivalPool = [
      'https://images.unsplash.com/photo-1533174072545-7a4b6ad7a6c3?w=600&q=80',
      'https://images.unsplash.com/photo-1492684223066-81342ee5ff30?w=600&q=80',
      'https://images.unsplash.com/photo-1516450360452-9312f5e86fc7?w=600&q=80',
    ];
    const theaterPool = [
      'https://images.unsplash.com/photo-1507676184212-d03ab07a01bf?w=600&q=80',
      'https://images.unsplash.com/photo-1460723237483-7a6dc9d0b212?w=600&q=80',
    ];

    if (cat === 'Konser') return concertPool[index % concertPool.length];
    if (cat === 'Festival') return festivalPool[index % festivalPool.length];
    if (cat === 'Tiyatro') return theaterPool[index % theaterPool.length];

    return 'https://images.unsplash.com/photo-1495446815901-a7297e633e8d?w=600&q=80';
  }

  getImageForCategory(cat) {
    return this.getImageForEvent('', cat, 0);
  }
}

module.exports = new EventService();
