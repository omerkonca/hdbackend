const TR_MONTHS = {
  ocak: 1,
  subat: 2,
  mart: 3,
  nisan: 4,
  mayis: 5,
  haziran: 6,
  temmuz: 7,
  agustos: 8,
  eylul: 9,
  ekim: 10,
  kasim: 11,
  aralik: 12,
};

function normTr(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/ı/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .trim();
}

function istanbulDateKeyLocal(ms = Date.now()) {
  const shiftMs = 8.5 * 60 * 60 * 1000;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Istanbul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms - shiftMs));
}

function addDaysToDateKey(dateKey, days) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function parseDutyStartFromRange(dateRange, referenceYear) {
  if (!dateRange) return null;
  const match = dateRange.match(/(\d{1,2})\s+([A-Za-zÇĞİÖŞÜçğıöşü]+)/);
  if (!match) return null;
  const day = parseInt(match[1], 10);
  const month = TR_MONTHS[normTr(match[2])];
  if (!month || !day) return null;
  return { year: referenceYear, month, day };
}

function toDateKey({ year, month, day }) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Kaynak sitedeki "Bugün/Yarın" sekmesi gece yarısından sonra güncellenmeyebilir;
 * nöbet metnindeki başlangıç tarihine göre İstanbul saatine göre etiket düzeltir.
 */
function effectiveDateLabel(pharmacy, nowMs = Date.now()) {
  const todayKey = istanbulDateKeyLocal(nowMs);
  const tomorrowKey = addDaysToDateKey(todayKey, 1);
  const refYear = parseInt(todayKey.slice(0, 4), 10);
  const refMonth = parseInt(todayKey.slice(5, 7), 10);

  const start = parseDutyStartFromRange(pharmacy.dateRange, refYear);
  if (!start) {
    return pharmacy.dateLabel === 'Yarın' ? 'Yarın' : 'Bugün';
  }

  let year = refYear;
  if (start.month === 12 && refMonth === 1) {
    year = refYear - 1;
  } else if (start.month === 1 && refMonth === 12) {
    year = refYear + 1;
  }

  const startKey = toDateKey({ ...start, year });

  if (startKey === todayKey) return 'Bugün';
  if (startKey === tomorrowKey) return 'Yarın';
  return 'Eski';
}

/** Kaydın nöbet tarihi metinden okunabiliyor VE şu anki nöbet gününe mi ait? */
function isCurrentDuty(pharmacy, nowMs = Date.now()) {
  const year = parseInt(istanbulDateKeyLocal(nowMs).slice(0, 4), 10);
  if (!parseDutyStartFromRange(pharmacy?.dateRange, year)) return false;
  return effectiveDateLabel(pharmacy, nowMs) === 'Bugün';
}

function normalizePharmacyDateLabels(pharmacies, nowMs = Date.now()) {
  if (!Array.isArray(pharmacies)) return pharmacies;
  const mapped = pharmacies
    .map((p) => ({
      ...p,
      dateLabel: effectiveDateLabel(p, nowMs),
    }))
    .filter((p) => p.dateLabel === 'Bugün' || p.dateLabel === 'Yarın');

  // GÜVENCE: Eğer hiç 'Bugün' kalmadıysa (tüm liste 'Yarın' olduysa veya tarih formatından ötürü),
  // ilk eczane mutlaka 'Bugün' olmalıdır. Kullanıcı asla 'Bugün nöbetçi eczane yok' görmemeli.
  const hasBugun = mapped.some((p) => p.dateLabel === 'Bugün');
  if (!hasBugun && mapped.length > 0) {
    mapped[0].dateLabel = 'Bugün';
  }

  return mapped.sort((a, b) => {
    const order = (label) => (label === 'Bugün' ? 0 : 1);
    return order(a.dateLabel) - order(b.dateLabel);
  });
}

module.exports = {
  // Nöbet günü 08:30'da değişir: 02:00'de hâlâ önceki günün nöbeti sürer.
  dutyDateKey: istanbulDateKeyLocal,
  isCurrentDuty,
  effectiveDateLabel,
  normalizePharmacyDateLabels,
};
