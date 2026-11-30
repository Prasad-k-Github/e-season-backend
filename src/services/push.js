// Push notifications to phones through Firebase Cloud Messaging (HTTP v1 API, free).
// No extra package: the service-account key signs a short-lived JWT that Google exchanges for an access token.
// Everything is best effort and never throws: if push is not configured or Google is unreachable, the
// notification is still saved in the app and sent over the live stream / e-mail.
const fs = require('fs');
const jwt = require('jsonwebtoken');
const { z } = require('zod');
const db = require('../db');
const config = require('../config');
const { bad } = require('../utils/httpError');
const { newId } = require('../utils/crypto');
const { nowSql } = require('../utils/time');

let account = null; // parsed service-account JSON, loaded once
let accessToken = { value: null, expiresAt: 0 };
let fetcher = (url, opts) => fetch(url, opts); // replaced in tests
let forceEnabled = false;                      // tests

function loadAccount() {
  if (account) return account;
  const p = config.fcm.serviceAccountPath;
  if (!p) return null;
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!j.project_id || !j.client_email || !j.private_key) throw new Error('missing project_id, client_email or private_key');
    account = j;
  } catch (err) {
    console.error('[push] cannot read the Firebase service account file:', err.message);
    config.fcm.serviceAccountPath = null; // do not retry on every notification
  }
  return account;
}

const enabled = () => forceEnabled || !!loadAccount();

async function getAccessToken() {
  if (accessToken.value && Date.now() < accessToken.expiresAt - 60000) return accessToken.value;
  const a = loadAccount();
  const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign(
    { iss: a.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 },
    a.private_key, { algorithm: 'RS256' });
  const res = await fetcher('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Google sign-in answered ${res.status}`);
  const j = await res.json();
  accessToken = { value: j.access_token, expiresAt: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return accessToken.value;
}

/** Sends one message to one phone. Returns 'ok', 'gone' (token no longer valid) or 'failed'. */
async function sendOne(token, { title, body, data }) {
  try {
    const access = await getAccessToken();
    const res = await fetcher(`https://fcm.googleapis.com/v1/projects/${(account || {}).project_id}/messages:send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: {
        token,
        notification: { title, body },
        data: Object.fromEntries(Object.entries(data || {}).map(([k, v]) => [k, String(v)])),
        android: { priority: 'HIGH', notification: { channel_id: 'eseason_default' } },
      } }),
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) return 'ok';
    if (res.status === 404 || res.status === 400) {
      const text = await res.text().catch(() => '');
      if (/UNREGISTERED|NOT_FOUND|INVALID_ARGUMENT/.test(text)) return 'gone';
    }
    console.warn('[push] FCM answered', res.status);
    return 'failed';
  } catch (err) {
    console.warn('[push] could not send:', err.message);
    return 'failed';
  }
}

/** Pushes a notification to every phone this passenger is signed in on. Never throws. */
async function sendToUser(userId, { title, body, data }) {
  try {
    if (!enabled()) return 0;
    const rows = await db.query('SELECT id, token FROM device_tokens WHERE user_id = ?', [userId]);
    let delivered = 0;
    for (const r of rows) {
      const result = await sendOne(r.token, { title, body: String(body || '').slice(0, 300), data });
      if (result === 'ok') delivered++;
      if (result === 'gone') await db.execute('DELETE FROM device_tokens WHERE id = ?', [r.id]);
    }
    return delivered;
  } catch (err) {
    console.warn('[push] failed:', err.message);
    return 0;
  }
}

const deviceSchema = z.object({
  token: z.string().trim().min(20).max(300),
  platform: z.enum(['android', 'ios']).default('android'),
});

/** The app tells us its FCM token (on every start, because it can change). A token belongs to one passenger at a time. */
async function registerDevice(user, body) {
  const parsed = deviceSchema.safeParse(body || {});
  if (!parsed.success) throw bad('Send the device token', 'bad_token');
  const { token, platform } = parsed.data;
  const now = nowSql();
  const existing = await db.one('SELECT id FROM device_tokens WHERE token = ?', [token]);
  if (existing) {
    await db.execute('UPDATE device_tokens SET user_id = ?, platform = ?, last_seen_at = ? WHERE id = ?', [user.id, platform, now, existing.id]);
  } else {
    await db.execute('INSERT INTO device_tokens (id, user_id, token, platform, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
      [newId(), user.id, token, platform, now, now]);
  }
  return { ok: true, pushEnabled: enabled() };
}

/** Sign-out: this phone stops receiving this passenger's notifications. */
async function removeDevice(user, body) {
  const token = body && typeof body.token === 'string' ? body.token : '';
  if (token) await db.execute('DELETE FROM device_tokens WHERE user_id = ? AND token = ?', [user.id, token]);
  return { ok: true };
}

module.exports = { sendToUser, registerDevice, removeDevice, enabled,
  _test: { setFetcher: (f) => { fetcher = f; }, setEnabled: (v) => { forceEnabled = v; }, reset: () => { account = null; accessToken = { value: null, expiresAt: 0 }; } } };
