/**
 * Veri kaynaklarinin saglik kaydi.
 *
 * Her servis canli kaynaktan veri alinca recordSuccess, alamayinca
 * recordFailure cagirir. Durum bellekte tutulur ve Supabase
 * `source_health` tablosuna yazilir; Supabase'deki `health-watchdog`
 * fonksiyonu bu tabloya bakip sorun olunca yoneticiye push gonderir
 * (Render kapaliyken de calisir).
 *
 * Kota dostu: tabloya yalnizca durum degisince (basarili <-> hatali) ya da
 * basarili kaynak icin en fazla 30 dakikada bir yazilir.
 */
const { getSupabaseAdmin } = require('../utils/supabaseAdmin');

const HEARTBEAT_MS = 30 * 60 * 1000;

/** Kaynak kodu -> panelde gorunen ad. */
const LABELS = {
  finance: 'Döviz & altın (Truncgil)',
  fuel: 'Akaryakıt fiyatları',
  pharmacy: 'Nöbetçi eczaneler',
  weather: 'Hava durumu',
  prayer: 'Namaz vakitleri',
  outages: 'Elektrik/su kesintileri',
};

const state = new Map();

function entry(source) {
  if (!state.has(source)) {
    state.set(source, {
      source,
      label: LABELS[source] || source,
      lastSuccessAt: null,
      lastFailureAt: null,
      failingSince: null,
      consecutiveFailures: 0,
      lastError: null,
      detail: null,
      persistedAt: 0,
      persistedFailing: null,
    });
  }
  return state.get(source);
}

function toRow(e) {
  return {
    source: e.source,
    label: e.label,
    last_success_at: e.lastSuccessAt ? new Date(e.lastSuccessAt).toISOString() : null,
    last_failure_at: e.lastFailureAt ? new Date(e.lastFailureAt).toISOString() : null,
    failing_since: e.failingSince ? new Date(e.failingSince).toISOString() : null,
    consecutive_failures: e.consecutiveFailures,
    last_error: e.lastError,
    detail: e.detail,
    updated_at: new Date().toISOString(),
  };
}

function maybePersist(e) {
  const failing = e.failingSince != null;
  const flipped = e.persistedFailing !== failing;
  if (!flipped && Date.now() - e.persistedAt < HEARTBEAT_MS) return;
  const db = getSupabaseAdmin();
  if (!db) return;
  e.persistedAt = Date.now();
  e.persistedFailing = failing;
  db.from('source_health')
    .upsert(toRow(e), { onConflict: 'source' })
    .then(({ error }) => {
      if (error) {
        e.persistedAt = 0; // sonraki cagrida tekrar dene
        console.warn(`[sourceHealth] ${e.source} yazilamadi:`, error.message);
      }
    })
    .catch(() => {
      e.persistedAt = 0;
    });
}

function recordSuccess(source, detail = null) {
  const e = entry(source);
  e.lastSuccessAt = Date.now();
  e.failingSince = null;
  e.consecutiveFailures = 0;
  e.detail = detail ? String(detail).slice(0, 200) : null;
  maybePersist(e);
}

function recordFailure(source, error) {
  const e = entry(source);
  const now = Date.now();
  e.lastFailureAt = now;
  if (e.failingSince == null) e.failingSince = now;
  e.consecutiveFailures += 1;
  e.lastError = String(error?.message || error || 'bilinmeyen hata').slice(0, 300);
  maybePersist(e);
}

/** Bellekteki anlik durum (yonetim paneli icin). */
function snapshot() {
  return [...state.values()].map((e) => {
    const row = toRow(e);
    delete row.updated_at;
    return row;
  });
}

module.exports = { recordSuccess, recordFailure, snapshot, LABELS };
