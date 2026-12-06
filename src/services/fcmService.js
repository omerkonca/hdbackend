const admin = require('firebase-admin');

let initialized = false;

function ensureFirebase() {
  if (initialized) return true;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) return false;
  try {
    const serviceAccount = JSON.parse(raw);
    if (!admin.apps.length) {
      admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    }
    initialized = true;
    return true;
  } catch (err) {
    console.error('[FCM] init failed:', err.message);
    return false;
  }
}

/** Cihazın artık var olmadığını gösteren FCM hataları (geçici hatalar dahil değil). */
const DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

async function sendMulticast(tokens, { title, body, data = {} }) {
  if (!ensureFirebase() || tokens.length === 0) {
    return { sent: 0, failed: tokens.length, error: 'FCM not configured or no tokens' };
  }

  const stringData = {};
  for (const [key, value] of Object.entries(data || {})) {
    stringData[String(key)] = String(value ?? '');
  }

  const chunks = [];
  for (let i = 0; i < tokens.length; i += 500) {
    chunks.push(tokens.slice(i, i + 500));
  }

  let sent = 0;
  let failed = 0;
  const deadTokens = [];
  const errorCodes = {};

  for (const batch of chunks) {
    const response = await admin.messaging().sendEachForMulticast({
      tokens: batch,
      notification: { title, body },
      data: stringData,
      android: { priority: 'high' },
      apns: {
        headers: {
          'apns-priority': '10',
        },
        payload: {
          aps: {
            sound: 'default',
          },
        },
      },
    });
    sent += response.successCount;
    failed += response.failureCount;
    response.responses.forEach((r, idx) => {
      if (r.success) return;
      const code = r.error?.code || 'unknown';
      errorCodes[code] = (errorCodes[code] || 0) + 1;
      if (DEAD_TOKEN_CODES.has(code)) deadTokens.push(batch[idx]);
    });
  }

  // Ölü anahtarları sil: bir sonraki gönderimde yine "başarısız" sayılmasınlar.
  let removed = 0;
  if (deadTokens.length > 0) {
    try {
      removed = await require('./pushTokenService').deleteDeviceTokens(deadTokens);
    } catch (e) {
      console.error('[FCM] dead token cleanup failed:', e.message);
    }
  }
  if (failed > 0) console.log('[FCM] multicast failures:', errorCodes, 'removed dead tokens:', removed);

  return { sent, failed, removed, errorCodes };
}

async function sendToTopic(topic, { title, body, data = {}, collapseKey = null }) {
  if (!ensureFirebase()) {
    return { success: false, error: 'FCM not configured' };
  }
  const topicName = String(topic || '').trim();
  if (!topicName) {
    return { success: false, error: 'Topic required' };
  }

  const stringData = {};
  for (const [key, value] of Object.entries(data || {})) {
    stringData[String(key)] = String(value ?? '');
  }

  const apnsHeaders = {
    'apns-priority': '10',
  };
  if (collapseKey) {
    apnsHeaders['apns-collapse-id'] = String(collapseKey);
  }

  try {
    const messageId = await admin.messaging().send({
      topic: topicName,
      notification: {
        title: String(title || '').trim() || 'Yeni haber',
        body: String(body || '').trim() || 'Detaylar için uygulamayı açın.',
      },
      data: stringData,
      android: {
        priority: 'high',
        notification: {
          channelId: 'push_broadcast',
          sound: 'default',
          priority: 'max',
          defaultSound: true,
          defaultVibrateTimings: true,
        },
        ...(collapseKey ? { collapseKey: String(collapseKey) } : {}),
      },
      apns: {
        headers: apnsHeaders,
        payload: {
          aps: {
            sound: 'default',
            badge: 1,
          },
        },
      },
    });
    return { success: true, messageId };
  } catch (err) {
    console.error(`[FCM] sendToTopic(${topicName}) failed:`, err.message);
    return { success: false, error: err.message };
  }
}

async function sendToDevice(token, { title, body, data = {}, collapseKey = null }) {
  if (!ensureFirebase() || !token) {
    return { success: false, error: 'FCM not configured or no token' };
  }

  const stringData = {};
  for (const [key, value] of Object.entries(data || {})) {
    stringData[String(key)] = String(value ?? '');
  }

  const apnsHeaders = {
    'apns-priority': '10',
  };
  if (collapseKey) {
    apnsHeaders['apns-collapse-id'] = String(collapseKey);
  }

  try {
    const messageId = await admin.messaging().send({
      token: String(token).trim(),
      notification: {
        title: String(title || '').trim() || 'Bildirim',
        body: String(body || '').trim() || 'Detaylar için uygulamayı açın.',
      },
      data: stringData,
      android: {
        priority: 'high',
        ...(collapseKey ? { collapseKey: String(collapseKey) } : {}),
      },
      apns: {
        headers: apnsHeaders,
        payload: {
          aps: {
            sound: 'default',
            badge: 1,
          },
        },
      },
    });
    return { success: true, messageId };
  } catch (err) {
    console.error(`[FCM] sendToDevice failed:`, err.message);
    return { success: false, error: err.message };
  }
}

function isFcmConfigured() {
  return ensureFirebase();
}

module.exports = {
  sendMulticast,
  sendToTopic,
  sendToDevice,
  isFcmConfigured,
};
