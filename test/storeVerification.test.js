// Satın alma doğrulaması: Apple ve Google yanıtlarından Plus hakkı doğru çıkıyor mu?
// Ağ çağrıları sahte `node-fetch` ile yapılır; gerçek mağazaya gidilmez.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

let routes = [];
function fakeFetch(url) {
  const route = routes.find((r) => String(url).includes(r.match));
  if (!route) throw new Error(`beklenmeyen istek: ${url}`);
  const { status = 200, body } = route;
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body ?? ''),
  });
}
require.cache[require.resolve('node-fetch')] = { id: 'node-fetch', loaded: true, exports: fakeFetch };

const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.APPLE_IAP_ISSUER_ID = 'issuer';
process.env.APPLE_IAP_KEY_ID = 'kid';
process.env.APPLE_IAP_PRIVATE_KEY = ec.privateKey.export({ type: 'pkcs8', format: 'pem' });
process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON = JSON.stringify({
  client_email: 'sa@test.iam.gserviceaccount.com',
  private_key: rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }),
});

const store = require('../src/services/storeVerificationService');

const BUNDLE = 'net.hepsiduzici.hepsiDuzici';
const PLUS = new Set(['plus_monthly', 'plus_yearly']);
const DAY = 24 * 60 * 60 * 1000;
const jws = (payload) => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;

function appleTx({ status = 1, productId = 'plus_monthly', expires = Date.now() + 10 * DAY, revoked, grace, id = '1' }) {
  return {
    status,
    originalTransactionId: 'orig-1',
    signedTransactionInfo: jws({ productId, expiresDate: expires, transactionId: id, revocationDate: revoked }),
    signedRenewalInfo: jws({ autoRenewStatus: 1, gracePeriodExpiresDate: grace }),
  };
}
const appleBody = (...txs) => ({ bundleId: BUNDLE, data: [{ lastTransactions: txs }] });

beforeEach(() => {
  routes = [];
});

test('Apple JWT is ES256 and signed with the configured key', () => {
  const [h, p, s] = store.appleJwt().split('.');
  assert.equal(JSON.parse(Buffer.from(h, 'base64url')).alg, 'ES256');
  assert.equal(JSON.parse(Buffer.from(p, 'base64url')).bid, BUNDLE);
  const ok = crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'));
  assert.equal(ok, true);
});

test('Apple: active subscription grants Plus', async () => {
  routes = [{ match: 'api.storekit.itunes', body: appleBody(appleTx({})) }];
  const r = await store.verifyApple({ transactionId: '1', productIds: PLUS });
  assert.equal(r.active, true);
  assert.equal(r.sandbox, false);
  assert.equal(r.productId, 'plus_monthly');
});

test('Apple: TestFlight purchase is found on sandbox after production 404', async () => {
  routes = [
    { match: 'api.storekit.itunes', status: 404, body: {} },
    { match: 'storekit-sandbox', body: appleBody(appleTx({})) },
  ];
  const r = await store.verifyApple({ transactionId: '1', productIds: PLUS });
  assert.equal(r.sandbox, true);
  assert.equal(r.active, true);
});

test('Apple: refunded (revoked) or expired subscription does not grant Plus', async () => {
  routes = [{ match: 'api.storekit.itunes', body: appleBody(appleTx({ revoked: Date.now() - DAY })) }];
  assert.equal((await store.verifyApple({ transactionId: '1', productIds: PLUS })).active, false);
  routes = [{ match: 'api.storekit.itunes', body: appleBody(appleTx({ status: 2, expires: Date.now() - DAY })) }];
  assert.equal((await store.verifyApple({ transactionId: '1', productIds: PLUS })).active, false);
});

test('Apple: billing grace period keeps Plus until grace ends', async () => {
  routes = [{
    match: 'api.storekit.itunes',
    body: appleBody(appleTx({ status: 4, expires: Date.now() - DAY, grace: Date.now() + 3 * DAY })),
  }];
  assert.equal((await store.verifyApple({ transactionId: '1', productIds: PLUS })).active, true);
});

test('Apple: an active subscription wins over a revoked one that expires later', async () => {
  routes = [{
    match: 'api.storekit.itunes',
    body: appleBody(
      appleTx({ id: 'a', expires: Date.now() + 5 * DAY }),
      appleTx({ id: 'b', productId: 'plus_yearly', expires: Date.now() + 300 * DAY, revoked: Date.now() - DAY }),
    ),
  }];
  const r = await store.verifyApple({ transactionId: 'a', productIds: PLUS });
  assert.equal(r.active, true);
  assert.equal(r.transactionId, 'a');
});

test('Apple: wrong bundle id and non-Plus products are rejected', async () => {
  routes = [{ match: 'api.storekit.itunes', body: { ...appleBody(appleTx({})), bundleId: 'com.other.app' } }];
  await assert.rejects(store.verifyApple({ transactionId: '1', productIds: PLUS }), /paket kimliği/);
  routes = [{ match: 'api.storekit.itunes', body: appleBody(appleTx({ productId: 'coins_100' })) }];
  await assert.rejects(store.verifyApple({ transactionId: '1', productIds: PLUS }), /Plus aboneliği yok/);
});

function googleRoutes(sub) {
  return [
    { match: 'oauth2.googleapis.com', body: { access_token: 'tok', expires_in: 3600 } },
    { match: 'androidpublisher', body: sub },
  ];
}
const googleSub = (state, expiresInDays, productId = 'plus_monthly') => ({
  subscriptionState: state,
  latestOrderId: 'GPA.1',
  lineItems: [{ productId, expiryTime: new Date(Date.now() + expiresInDays * DAY).toISOString() }],
});

test('Google: active, grace and canceled-but-paid grant Plus; expired does not', async () => {
  for (const [state, days, expected] of [
    ['SUBSCRIPTION_STATE_ACTIVE', 10, true],
    ['SUBSCRIPTION_STATE_IN_GRACE_PERIOD', 2, true],
    ['SUBSCRIPTION_STATE_CANCELED', 5, true],
    ['SUBSCRIPTION_STATE_CANCELED', -1, false],
    ['SUBSCRIPTION_STATE_EXPIRED', -3, false],
    ['SUBSCRIPTION_STATE_ON_HOLD', 3, false],
  ]) {
    routes = googleRoutes(googleSub(state, days));
    const r = await store.verifyGoogle({ purchaseToken: 'pt', productIds: PLUS });
    assert.equal(r.active, expected, `${state} ${days}g`);
  }
});

test('Google: purchase without a Plus product is rejected', async () => {
  routes = googleRoutes(googleSub('SUBSCRIPTION_STATE_ACTIVE', 10, 'coins_100'));
  await assert.rejects(store.verifyGoogle({ purchaseToken: 'pt', productIds: PLUS }), /Plus aboneliği yok/);
  await assert.rejects(store.verifyGoogle({ purchaseToken: '', productIds: PLUS }), /purchaseToken eksik/);
});
