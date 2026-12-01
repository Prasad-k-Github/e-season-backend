// "Continue with Google": the app signs in with Google and sends us the Google ID token.
// Google itself checks the token's signature (tokeninfo endpoint); we check that it was issued for OUR app,
// that the e-mail is verified, and then either sign the passenger in or hand back e-mail proof for registration.
const db = require('../db');
const config = require('../config');
const { z } = require('zod');
const { bad, forbidden, HttpError } = require('../utils/httpError');
const { normalizeEmail } = require('../utils/validators');
const { nowSql } = require('../utils/time');
const { signUserToken, signEmailRegistrationToken } = require('../middleware/auth');
const { audit } = require('./audit');

let fetcher = (url, opts) => fetch(url, opts); // replaced in tests

const bodySchema = z.object({ idToken: z.string().trim().min(20).max(4000) });

/** Returns { email, name } for a valid Google ID token issued to this app, or throws. */
async function verifyIdToken(idToken) {
  const ids = config.google.clientIds;
  if (ids.length === 0) throw new HttpError(503, 'Google sign-in is not set up on the server', 'google_not_configured');
  let info;
  try {
    const res = await fetcher(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw bad('Google sign-in could not be verified. Try again.', 'google_invalid');
    info = await res.json();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, 'Could not reach Google. Check the connection and try again.', 'google_unreachable');
  }
  const issuerOk = info.iss === 'accounts.google.com' || info.iss === 'https://accounts.google.com';
  const verified = info.email_verified === true || info.email_verified === 'true';
  const email = normalizeEmail(info.email);
  if (!issuerOk || !ids.includes(info.aud) || !verified || !email) {
    throw bad('Google sign-in could not be verified. Try again.', 'google_invalid');
  }
  return { email, name: String(info.name || '').trim().slice(0, 100) };
}

async function signIn(body) {
  const { idToken } = bodySchema.parse(body || {});
  const { email, name } = await verifyIdToken(idToken);
  const user = await db.one('SELECT * FROM users WHERE email = ? AND deleted_at IS NULL', [email]);

  if (!user) {
    // No account yet: the e-mail is already proven by Google, so registration can skip the e-mail code.
    return { registered: false, email, name, registrationToken: signEmailRegistrationToken(email), expiresInSeconds: 30 * 60 };
  }
  if (user.is_disabled) throw forbidden(`This account was switched off. ${user.disabled_reason || 'Contact the E-Season office.'}`, 'account_disabled');
  if (!user.email_verified_at) { // Google has just verified this address
    await db.execute('UPDATE users SET email_verified_at = ?, updated_at = ? WHERE id = ?', [nowSql(), nowSql(), user.id]);
  }
  await audit({ userId: user.id, action: 'user.google_login', entity: 'user', entityId: user.id });
  return { registered: true, token: signUserToken(user.id), verificationStatus: user.verification_status };
}

module.exports = { signIn, _test: { setFetcher: (f) => { fetcher = f; } } };
