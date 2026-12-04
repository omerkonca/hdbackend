/**
 * Mağaza abonelik doğrulaması (sunucu tarafı).
 *
 * Uygulamanın "ben Plus'ım" demesine güvenilmez; satın alma App Store / Google Play
 * sunucularına sorulur.
 *
 * Ortam değişkenleri:
 *   Apple  : APPLE_IAP_ISSUER_ID, APPLE_IAP_KEY_ID, APPLE_IAP_PRIVATE_KEY (.p8 içeriği), APPLE_BUNDLE_ID
 *   Google : GOOGLE_PLAY_SERVICE_ACCOUNT_JSON (yoksa FIREBASE_SERVICE_ACCOUNT_JSON), GOOGLE_PLAY_PACKAGE_NAME
 */
const crypto = require('crypto');
const fetch = require('node-fetch');

const APPLE_BUNDLE_ID = process.env.APPLE_BUNDLE_ID || 'net.hepsiduzici.hepsiDuzici';
const GOOGLE_PACKAGE = process.env.GOOGLE_PLAY_PACKAGE_NAME || 'net.hepsiduzici.hepsi_duzici';

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

function decodeJwsPayload(jws) {
  try {
    const part = String(jws || '').split('.')[1];
    if (!part) return null;
    return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch (_) {
    return null;
  }
}

function readPrivateKey(raw) {
  return String(raw || '').replace(/\\n/g, '\n').trim();
}

// ---------------------------------------------------------------------------
// Apple — App Store Server API
// ---------------------------------------------------------------------------

function appleConfigured() {
  return Boolean(process.env.APPLE_IAP_ISSUER_ID && process.env.APPLE_IAP_KEY_ID && process.env.APPLE_IAP_PRIVATE_KEY);
}

function appleJwt() {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'ES256', kid: process.env.APPLE_IAP_KEY_ID, typ: 'JWT' };
  const payload = {
    iss: process.env.APPLE_IAP_ISSUER_ID,
    iat: now,
    exp: now + 15 * 60,
    aud: 'appstoreconnect-v1',
    bid: APPLE_BUNDLE_ID,
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = crypto.sign('sha256', Buffer.from(input), {
    key: readPrivateKey(process.env.APPLE_IAP_PRIVATE_KEY),
    dsaEncoding: 'ieee-p1363',
  });
  return `${input}.${b64url(sig)}`;
}

const APPLE_HOSTS = [
  { host: 'https://api.storekit.itunes.apple.com', sandbox: false },
  { host: 'https://api.storekit-sandbox.itunes.apple.com', sandbox: true },
];

/**
 * transactionId: uygulamadaki purchase.purchaseID
 * Döner: { active, productId, expiresAt, originalTransactionId, sandbox, status, autoRenew }
 */
async function verifyApple({ transactionId, productIds }) {
  if (!appleConfigured()) throw Object.assign(new Error('Apple doğrulaması yapılandırılmamış'), { code: 'NOT_CONFIGURED' });
  if (!transactionId) throw Object.assign(new Error('transactionId eksik'), { code: 'BAD_REQUEST' });

  const token = appleJwt();
  let lastErr = null;
  for (const { host, sandbox } of APPLE_HOSTS) {
    const res = await fetch(`${host}/inApps/v1/subscriptions/${encodeURIComponent(transactionId)}`, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 15000,
    });
    if (res.status === 404) {
      // Üretimde yoksa sandbox'ta dene (TestFlight / test hesapları)
      lastErr = new Error('Apple: işlem bulunamadı');
      continue;
    }
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Apple ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = await res.json();
    if (data.bundleId && data.bundleId !== APPLE_BUNDLE_ID) {
      throw new Error('Apple: paket kimliği uyuşmuyor');
    }

    let best = null;
    for (const group of data.data || []) {
      for (const last of group.lastTransactions || []) {
        const tx = decodeJwsPayload(last.signedTransactionInfo) || {};
        const renewal = decodeJwsPayload(last.signedRenewalInfo) || {};
        if (productIds && !productIds.has(tx.productId)) continue;
        // status: 1 aktif, 2 süresi doldu, 3 ödeme yeniden deneniyor, 4 ek süre, 5 iade/iptal
        const graceUntil = Number(renewal.gracePeriodExpiresDate) || 0;
        const expiresMs = Math.max(Number(tx.expiresDate) || 0, last.status === 4 ? graceUntil : 0);
        const active = (last.status === 1 || last.status === 4) && !tx.revocationDate && expiresMs > Date.now();
        const candidate = {
          active,
          productId: tx.productId,
          expiresAt: expiresMs ? new Date(expiresMs).toISOString() : null,
          originalTransactionId: String(last.originalTransactionId || tx.originalTransactionId || transactionId),
          transactionId: String(tx.transactionId || transactionId),
          sandbox,
          status: `apple:${last.status}`,
          autoRenew: renewal.autoRenewStatus === 1,
          priceMicros: Number.isFinite(Number(tx.price)) ? Number(tx.price) : null,
          currency: tx.currency || null,
        };
        // Aktif kayıt her zaman kazanır; aktiflik aynıysa süresi geç biten.
        // (Eskiden iade edilmiş ama geç biten kayıt aktif olanın yerine geçip
        // ödeme yapmış kullanıcının Plus'ını düşürebiliyordu.)
        const better =
          !best ||
          (candidate.active && !best.active) ||
          (candidate.active === best.active && (candidate.expiresAt || '') > (best.expiresAt || ''));
        if (better) best = candidate;
      }
    }
    if (!best) throw new Error('Apple: bu işlemde Plus aboneliği yok');
    return best;
  }
  throw lastErr || new Error('Apple doğrulaması başarısız');
}

// ---------------------------------------------------------------------------
// Google — Play Developer API (subscriptionsv2)
// ---------------------------------------------------------------------------

function googleServiceAccount() {
  const raw = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON || process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  try {
    const json = JSON.parse(raw);
    return json.client_email && json.private_key ? json : null;
  } catch (_) {
    return null;
  }
}

function googleConfigured() {
  return Boolean(googleServiceAccount());
}

let _googleToken = { value: null, exp: 0 };

async function googleAccessToken() {
  if (_googleToken.value && Date.now() < _googleToken.exp - 60_000) return _googleToken.value;
  const sa = googleServiceAccount();
  if (!sa) throw Object.assign(new Error('Google Play doğrulaması yapılandırılmamış'), { code: 'NOT_CONFIGURED' });
  const now = Math.floor(Date.now() / 1000);
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud: tokenUri,
    iat: now,
    exp: now + 3600,
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = crypto.sign('sha256', Buffer.from(input), readPrivateKey(sa.private_key));
  const res = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${input}.${b64url(sig)}`,
    }).toString(),
    timeout: 15000,
  });
  if (!res.ok) throw new Error(`Google OAuth ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  _googleToken = { value: data.access_token, exp: Date.now() + (data.expires_in || 3600) * 1000 };
  return _googleToken.value;
}

const GOOGLE_ENTITLED_STATES = new Set([
  'SUBSCRIPTION_STATE_ACTIVE',
  'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
  // Otomatik yenilemeyi kapatan kullanıcı ödediği dönem sonuna kadar Plus'tır
  'SUBSCRIPTION_STATE_CANCELED',
]);

/**
 * purchaseToken: uygulamadaki purchase.verificationData.serverVerificationData
 */
async function verifyGoogle({ purchaseToken, productIds }) {
  if (!purchaseToken) throw Object.assign(new Error('purchaseToken eksik'), { code: 'BAD_REQUEST' });
  const accessToken = await googleAccessToken();
  const url =
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(GOOGLE_PACKAGE)}` +
    `/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` }, timeout: 15000 });
  if (!res.ok) throw new Error(`Google Play ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();

  const items = (data.lineItems || []).filter((li) => !productIds || productIds.has(li.productId));
  if (!items.length) throw new Error('Google Play: bu satın almada Plus aboneliği yok');
  const item = items.sort((a, b) => String(b.expiryTime || '').localeCompare(String(a.expiryTime || '')))[0];
  const expiresMs = item.expiryTime ? new Date(item.expiryTime).getTime() : 0;
  const active = GOOGLE_ENTITLED_STATES.has(data.subscriptionState) && expiresMs > Date.now();

  return {
    active,
    productId: item.productId,
    expiresAt: expiresMs ? new Date(expiresMs).toISOString() : null,
    originalTransactionId: data.latestOrderId || null,
    transactionId: data.latestOrderId || null,
    sandbox: Boolean(data.testPurchase),
    status: `google:${data.subscriptionState}`,
    autoRenew: Boolean(item.autoRenewingPlan?.autoRenewEnabled),
    acknowledged: data.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
  };
}

function status() {
  return { apple: appleConfigured(), google: googleConfigured() };
}

module.exports = { verifyApple, verifyGoogle, status, decodeJwsPayload, appleJwt };
