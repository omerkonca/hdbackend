/**
 * Plus abonelik hakları (sunucu tarafında doğrulanmış).
 *
 * Akış:
 *  1. Uygulama satın alma / geri yükleme sonrası POST /api/premium/verify çağırır.
 *  2. Backend mağazaya sorar, sonucu premium_entitlements tablosuna yazar ve
 *     kısa ömürlü, imzalı bir erişim anahtarı (premium token) döndürür.
 *  3. Uygulama Plus içeriğini (akşam bülteninin tamamı) bu anahtarla ister.
 *  4. Anahtar en fazla 3 gün geçerlidir; uygulama POST /api/premium/status ile yeniler.
 *     Süresi dolan abonelik mağazaya yeniden sorulur (yenileme / iptal / iade yakalanır).
 */
const crypto = require('crypto');
const { requireSupabaseAdmin } = require('../utils/supabaseAdmin');
const store = require('./storeVerificationService');

const PLUS_PRODUCT_IDS = new Set(['hepsiduzici_plus_monthly', 'hepsiduzici_plus_yearly']);
const TOKEN_MAX_MS = 3 * 24 * 60 * 60 * 1000;
const REVERIFY_AFTER_MS = 60 * 60 * 1000;

function tokenSecret() {
  if (process.env.PREMIUM_TOKEN_SECRET) return process.env.PREMIUM_TOKEN_SECRET;
  const base = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base) throw new Error('PREMIUM_TOKEN_SECRET tanımlı değil');
  return crypto.createHash('sha256').update(`premium-token:${base}`).digest('hex');
}

const b64url = (s) => Buffer.from(s).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const fromB64url = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

function signToken(payload) {
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(crypto.createHmac('sha256', tokenSecret()).update(body).digest());
  return `${body}.${sig}`;
}

/** İmza ve süre kontrolü; geçersizse null */
function readToken(token) {
  try {
    const [body, sig] = String(token || '').split('.');
    if (!body || !sig) return null;
    const expected = b64url(crypto.createHmac('sha256', tokenSecret()).update(body).digest());
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(fromB64url(body));
    if (!payload?.k || !Number.isFinite(payload.exp) || payload.exp < Date.now()) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

function storeKeyFor(platform, result, purchaseToken) {
  if (platform === 'ios') return `ios:${result.originalTransactionId}`;
  return `android:${crypto.createHash('sha256').update(String(purchaseToken)).digest('hex').slice(0, 40)}`;
}

class PremiumEntitlementService {
  constructor() {
    this._cache = new Map(); // storeKey -> { row, at }
  }

  storeStatus() {
    return store.status();
  }

  async _askStore({ platform, transactionId, purchaseToken }) {
    if (platform === 'ios') return store.verifyApple({ transactionId, productIds: PLUS_PRODUCT_IDS });
    if (platform === 'android') return store.verifyGoogle({ purchaseToken, productIds: PLUS_PRODUCT_IDS });
    throw Object.assign(new Error('Geçersiz platform'), { code: 'BAD_REQUEST' });
  }

  async _saveEntitlement(row) {
    const db = requireSupabaseAdmin();
    const { error } = await db.from('premium_entitlements').upsert(row, { onConflict: 'store_key' });
    if (error) throw new Error(error.message);
    this._cache.set(row.store_key, { row, at: Date.now() });
  }

  /** Admin gelir istatistikleri pro_subscriptions'ı okur — doğrulanmış satın almayı oraya da yaz */
  async _recordRevenue({ platform, result, deviceId, appVersion }) {
    if (!result.transactionId) return;
    try {
      const db = requireSupabaseAdmin();
      const plan = result.productId === 'hepsiduzici_plus_yearly' ? 'yearly' : 'monthly';
      const base = {
        platform,
        product_id: result.productId,
        plan,
        transaction_id: result.transactionId,
        is_active: result.active,
        expires_at: result.expiresAt,
        updated_at: new Date().toISOString(),
      };
      const extended = {
        ...base,
        device_id: deviceId || null,
        is_sandbox: result.sandbox,
        environment: result.sandbox ? 'sandbox' : 'production',
        app_version: appVersion || null,
      };
      let { error } = await db.from('pro_subscriptions').upsert(extended, { onConflict: 'transaction_id' });
      if (error && /column/i.test(error.message)) {
        ({ error } = await db.from('pro_subscriptions').upsert(base, { onConflict: 'transaction_id' }));
      }
      if (error) console.warn('[premium] revenue record failed:', error.message);
    } catch (err) {
      console.warn('[premium] revenue record failed:', err.message);
    }
  }

  _issue(row) {
    if (!row || !row.is_active) return null;
    const subExp = new Date(row.expires_at).getTime();
    if (!Number.isFinite(subExp) || subExp <= Date.now()) return null;
    const exp = Math.min(subExp, Date.now() + TOKEN_MAX_MS);
    return { token: signToken({ k: row.store_key, exp }), expiresAt: new Date(exp).toISOString(), subscriptionExpiresAt: row.expires_at };
  }

  /** Satın alma / geri yükleme sonrası */
  async verifyPurchase({ platform, transactionId, purchaseToken, deviceId, appVersion }) {
    const result = await this._askStore({ platform, transactionId, purchaseToken });
    const row = {
      store_key: storeKeyFor(platform, result, purchaseToken),
      platform,
      product_id: result.productId,
      original_transaction_id: platform === 'ios' ? result.originalTransactionId : null,
      purchase_token: platform === 'android' ? purchaseToken : null,
      is_active: result.active,
      status: result.status,
      auto_renew: result.autoRenew,
      is_sandbox: result.sandbox,
      expires_at: result.expiresAt,
      last_device_id: deviceId || null,
      last_verified_at: new Date().toISOString(),
    };
    await this._saveEntitlement(row);
    await this._recordRevenue({ platform, result, deviceId, appVersion });
    return { active: row.is_active, expiresAt: row.expires_at, productId: row.product_id, ...(this._issue(row) || {}) };
  }

  async _loadRow(storeKey) {
    const cached = this._cache.get(storeKey);
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.row;
    const db = requireSupabaseAdmin();
    const { data, error } = await db.from('premium_entitlements').select('*').eq('store_key', storeKey).maybeSingle();
    if (error) throw new Error(error.message);
    if (data) this._cache.set(storeKey, { row: data, at: Date.now() });
    return data || null;
  }

  /** Süresi dolmuş / yaklaşan hakkı mağazaya yeniden sorar */
  async _refreshIfNeeded(row) {
    const expMs = new Date(row.expires_at).getTime();
    const lastMs = new Date(row.last_verified_at).getTime();
    const nearExpiry = !Number.isFinite(expMs) || expMs - Date.now() < 24 * 60 * 60 * 1000;
    if (!nearExpiry || (Number.isFinite(lastMs) && Date.now() - lastMs < REVERIFY_AFTER_MS)) return row;
    try {
      const result = await this._askStore({
        platform: row.platform,
        transactionId: row.original_transaction_id,
        purchaseToken: row.purchase_token,
      });
      const updated = {
        ...row,
        product_id: result.productId,
        is_active: result.active,
        status: result.status,
        auto_renew: result.autoRenew,
        expires_at: result.expiresAt,
        last_verified_at: new Date().toISOString(),
      };
      await this._saveEntitlement(updated);
      return updated;
    } catch (err) {
      console.warn('[premium] re-verify failed:', err.message);
      return row;
    }
  }

  /** Uygulama periyodik olarak anahtarını yeniler */
  async refreshToken(token) {
    // Süresi geçmiş ama imzası doğru anahtar da yenilenebilir (3 günlük pencere dolmuş olabilir)
    let payload = readToken(token);
    if (!payload) {
      try {
        const [body, sig] = String(token || '').split('.');
        const expected = b64url(crypto.createHmac('sha256', tokenSecret()).update(body).digest());
        if (sig && expected === sig) payload = JSON.parse(fromB64url(body));
      } catch (_) {}
    }
    if (!payload?.k) return { active: false };
    let row = await this._loadRow(payload.k);
    if (!row) return { active: false };
    row = await this._refreshIfNeeded(row);
    const issued = this._issue(row);
    return issued ? { active: true, ...issued } : { active: false, expiresAt: row.expires_at };
  }

  /** Plus içeriği isteyen her çağrıda: anahtar geçerli ve abonelik hâlâ aktif mi? */
  async hasAccess(token) {
    const payload = readToken(token);
    if (!payload) return false;
    try {
      const row = await this._loadRow(payload.k);
      if (!row || !row.is_active) return false;
      return new Date(row.expires_at).getTime() > Date.now();
    } catch (err) {
      // Veritabanı geçici olarak erişilemezse imzalı anahtara güven (en fazla 3 gün)
      console.warn('[premium] access check fallback:', err.message);
      return true;
    }
  }
}

module.exports = new PremiumEntitlementService();
module.exports._internal = { signToken, readToken };
