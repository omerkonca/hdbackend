/**
 * Akşam bülteni (AI muhabir) yardımcıları:
 *  - clusterNews: aynı olayı anlatan haberleri tek maddede toplar
 *  - findUngrounded / scrubUngrounded: modelin kaynakta olmayan sayı ve isim yazmasını yakalar
 *  - renderFullText: yapılandırılmış rapordan uygulamanın okuduğu düz metni üretir
 */
const { normalizeForCompare } = require('./helpers');

const TITLE_STOP_WORDS = new Set([
  'ile', 've', 'icin', 'bir', 'bu', 'da', 'de', 'den', 'dan', 'olan', 'oldu', 'gibi', 'daha', 'cok',
  'en', 'mi', 'mu', 'ne', 'her', 'sonra', 'once', 'kadar', 'uzere', 'yeni', 'son', 'dakika',
  'duzici', 'duzicinde', 'duzicili', 'duzicide', 'osmaniye', 'osmaniyede', 'ilcesi', 'ilce', 'ilcede',
  'haber', 'haberi', 'gazetesi', 'sabir', 'hasret',
]);

function titleTokens(title) {
  return new Set(
    normalizeForCompare(title)
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !TITLE_STOP_WORDS.has(w))
      // Türkçe ekleri kabaca at: "yolunda" ~ "yolu" ~ "yol" eşleşsin
      .map((w) => (w.length > 5 ? w.slice(0, 5) : w)),
  );
}

function similarity(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  const union = a.size + b.size - inter;
  const jaccard = inter / union;
  // Kısa başlık uzun başlığın içinde kalıyorsa (aynı olay, farklı ayrıntı)
  const containment = inter / Math.min(a.size, b.size);
  return Math.max(jaccard, containment >= 0.75 && inter >= 3 ? containment : 0);
}

/**
 * items: [{ n: newsItem, ... }] — aynı olayı anlatanları birleştirir.
 * Dönen her küme: { items: [...], lead } (lead = en uzun metinli haber).
 */
function clusterNews(entries, { threshold = 0.5 } = {}) {
  const tokens = entries.map((e) => titleTokens(e.n.title));
  const parent = entries.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));

  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      if (similarity(tokens[i], tokens[j]) >= threshold) {
        parent[find(j)] = find(i);
      }
    }
  }

  const groups = new Map();
  entries.forEach((e, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(e);
  });

  const textLen = (e) => String(e.n.fullText || e.n.summary || '').length;
  return [...groups.values()].map((items) => {
    const sorted = [...items].sort((a, b) => textLen(b) - textLen(a));
    return { items: sorted, lead: sorted[0] };
  });
}

// ---------------------------------------------------------------------------
// Uydurma kontrolü
// ---------------------------------------------------------------------------

const NUMBER_RE = /\d+(?:[.,:]\d+)*/g;

function numberVariants(token) {
  const t = String(token);
  const set = new Set([t, t.replace(/[.,:]/g, '.'), t.replace(/[.,:]/g, ':'), t.replace(/[.,:]/g, ',')]);
  // "14.00" ↔ "14" ; "08:30" ↔ "8:30"
  set.add(t.replace(/^0+(\d)/, '$1'));
  return [...set];
}

function buildCorpus(text) {
  const norm = ` ${normalizeForCompare(text).replace(/[^a-z0-9]+/g, ' ')}`;
  const numbers = new Set();
  for (const m of String(text).matchAll(NUMBER_RE)) {
    for (const v of numberVariants(m[0])) numbers.add(v);
    // "₺1.234,56" gibi kombinasyonların parçaları da geçerli sayılır
    for (const part of m[0].split(/[.,:]/)) numbers.add(part.replace(/^0+(\d)/, '$1'));
  }
  const words = new Set(norm.split(' ').filter(Boolean));
  return { norm, numbers, words };
}

// Kaynakta geçmese de modelin yazabileceği büyük harfli kelimeler
const NAME_ALLOWLIST = new Set([
  'duzici', 'osmaniye', 'hepsi', 'turkiye', 'allah', 'aksam', 'bulteni', 'bulten', 'haftalik',
  'pazartesi', 'sali', 'carsamba', 'persembe', 'cuma', 'cumartesi', 'pazar',
  'ocak', 'subat', 'mart', 'nisan', 'mayis', 'haziran', 'temmuz', 'agustos', 'eylul', 'ekim', 'kasim', 'aralik',
  'belediye', 'belediyesi', 'baskani', 'baskan', 'kaymakam', 'kaymakamligi', 'valilik', 'valiligi',
  'mahallesi', 'mahalle', 'koyu', 'caddesi', 'sokak', 'sokagi', 'bulvari',
  'elektrik', 'su', 'dogalgaz', 'hava', 'durumu', 'eczane', 'nobetci', 'haftanin', 'ozeti',
]);

/** Türkçe kelimenin kökü kaynakta geçiyor mu? ("Yılmaz'ın" → "yilmaz") */
function wordGrounded(word, corpus) {
  const w = normalizeForCompare(word).replace(/['’].*$/, '').replace(/[^a-z0-9]/g, '');
  if (!w || w.length < 3) return true;
  if (NAME_ALLOWLIST.has(w) || corpus.words.has(w)) return true;
  // Ek almış hali: kökün ilk 5 harfi kaynakta bir kelimenin başında geçiyorsa kabul
  const stem = w.slice(0, Math.max(4, Math.min(w.length, 5)));
  return corpus.norm.includes(` ${stem}`);
}

function splitSentences(text) {
  return String(text || '')
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Bir cümlede kaynakta olmayan sayı veya özel isim dizisi varsa döndürür. */
function ungroundedInSentence(sentence, corpus) {
  const problems = [];
  for (const m of sentence.matchAll(NUMBER_RE)) {
    const ok = numberVariants(m[0]).some((v) => corpus.numbers.has(v));
    if (!ok) problems.push(m[0]);
  }

  // Ardışık büyük harfle başlayan kelimeler (kişi / kurum / yer adı). Cümle başındaki
  // kelime büyük harfle başlamak zorunda olduğundan diziden çıkarılır.
  const words = sentence.split(/\s+/);
  let run = [];
  const flush = () => {
    if (run.length >= 2) {
      // Dizinin yarısından fazlası kaynakta yoksa uydurma isim say
      // ("Mehmet Kaya" ✗, "Allah Rahmet" ✓ — tek bilinmeyen kelime yetmez)
      const missing = run.filter((r) => !wordGrounded(r.w, corpus));
      if (missing.length * 2 > run.length) problems.push(run.map((r) => r.w).join(' '));
    }
    run = [];
  };
  words.forEach((raw, idx) => {
    const w = raw.replace(/^[^\p{L}]+|[^\p{L}'’]+$/gu, '');
    const isCap = /^\p{Lu}\p{Ll}/u.test(w);
    if (isCap && idx > 0) run.push({ w, idx });
    else flush();
  });
  flush();
  return problems;
}

/** Metindeki tüm kaynaksız ifadeleri listeler. */
function findUngrounded(text, corpus) {
  const out = [];
  for (const s of splitSentences(text)) out.push(...ungroundedInSentence(s, corpus));
  return out;
}

/** Kaynaksız ifade içeren cümleleri metinden çıkarır. */
function scrubUngrounded(text, corpus) {
  const removed = [];
  const kept = [];
  for (const s of splitSentences(text)) {
    const problems = ungroundedInSentence(s, corpus);
    if (problems.length) removed.push({ sentence: s, problems });
    else kept.push(s);
  }
  return { text: kept.join(' '), removed };
}

// ---------------------------------------------------------------------------
// Rapor → düz metin
// ---------------------------------------------------------------------------

function renderFullText(report) {
  const parts = [];
  if (report.intro) parts.push(report.intro);

  if (report.stories?.length) {
    parts.push('📰 GÜNÜN GELİŞMELERİ:');
    for (const s of report.stories) {
      const srcNames = [...new Set((s.sources || []).map((x) => x.sourceName).filter(Boolean))];
      const head = s.headline ? `${s.headline}. ` : '';
      parts.push(`${head}${s.body}${srcNames.length ? ` (Kaynak: ${srcNames.join(', ')})` : ''}`);
    }
  }

  if (report.osmaniyeNote) parts.push(`🏙️ OSMANİYE GENELİ: ${report.osmaniyeNote}`);

  if (report.weekly && report.weekSummary) {
    parts.push(`🗓️ HAFTANIN ÖZETİ: ${report.weekSummary}`);
  }

  // Şehir rehberi — veriden doğrudan, modelden değil
  if (report.outages?.length) {
    const lines = report.outages.map(
      (o) => `• ${o.type}${o.area ? ` — ${o.area}` : ''}${o.when ? ` (${o.when})` : ''}${o.finished ? ' — tamamlandı' : ''}`,
    );
    parts.push(`⚡ ELEKTRİK & ALTYAPI:\n${lines.join('\n')}`);
  } else if (report.outagesKnown) {
    parts.push('⚡ ELEKTRİK & ALTYAPI: İlçemizde bugün için kayıtlı planlı bir kesinti bulunmuyor.');
  }

  if (report.pharmacies?.length) {
    const lines = report.pharmacies.map(
      (p) => `• ${p.name}${p.address ? ` — ${p.address}` : ''}${p.phone ? ` (${p.phone})` : ''}`,
    );
    parts.push(`💊 NÖBETÇİ ECZANE:\n${lines.join('\n')}`);
  }

  if (report.weather?.note) parts.push(`☀️ HAVA DURUMU: ${report.weather.note}`);

  if (report.roads?.length) {
    parts.push(`🚧 YOL & TRAFİK:\n${report.roads.map((r) => `• ${r.title}${r.subtitle ? ` (${r.subtitle})` : ''}`).join('\n')}`);
  }

  if (report.fuelChanges?.length) {
    const lines = report.fuelChanges.map((f) => {
      const dir = f.newPrice > f.oldPrice ? 'zam' : 'indirim';
      return `• ${f.name}: ${f.oldPrice} → ${f.newPrice} ${f.unit} (${dir})`;
    });
    parts.push(`⛽ AKARYAKIT:\n${lines.join('\n')}`);
  }

  if (report.events?.length) {
    parts.push(`🎭 ETKİNLİKLER:\n${report.events.map((e) => `• ${e.title}${e.when ? ` (${e.when})` : ''}${e.venue ? ` — ${e.venue}` : ''}`).join('\n')}`);
  }

  if (report.obituaries?.length) {
    parts.push(
      `🕊️ VEFAT İLANLARI:\n${report.obituaries.map((o) => `• ${o.name}${o.address ? ` — ${o.address}` : ''}`).join('\n')}\nMerhumlara Allah'tan rahmet, yakınlarına başsağlığı dileriz.`,
    );
  }

  if (report.locked && (report.locked.stories || report.locked.weekly)) {
    const bits = [];
    if (report.locked.stories) bits.push(`${report.locked.stories} haber daha`);
    if (report.locked.weekly) bits.push('haftanın özeti');
    const heads = (report.locked.headlines || []).slice(0, 3);
    parts.push(
      `🔒 PLUS: Bültenin devamı (${bits.join(' ve ')}) Hepsi Düziçi Plus üyelerine açık.` +
        (heads.length ? ` Devamında: ${heads.join(' · ')}.` : '') +
        ' Uygulamanın güncel sürümünden Plus ile okuyabilirsiniz.',
    );
  }

  if (report.questionOfTheDay) {
    parts.push(`🗣️ GÜNÜN SORUSU: ${report.questionOfTheDay} Yorumlarda buluşalım!`);
  }

  parts.push(report.weekly ? 'Hepsi Düziçi · Haftalık Bülten' : 'Hepsi Düziçi · Akşam Bülteni');
  return parts.join('\n\n').trim();
}

module.exports = {
  clusterNews,
  titleTokens,
  similarity,
  buildCorpus,
  findUngrounded,
  scrubUngrounded,
  renderFullText,
};
