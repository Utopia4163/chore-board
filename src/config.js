/**
 * config.js — settings read from the environment.
 */

'use strict';

require('dotenv').config();

const PORT = Number(process.env.PORT) || 3000;

// The address people type to reach the app. Used to build absolute links.
const APP_URL = (process.env.APP_URL || `http://localhost:${PORT}`).trim().replace(/\/+$/, '');

// Who may make a new household after the first: 'closed' (nobody), 'open' (anyone)
// or 'invite' (only with a single-use link from the operator).
const householdCreation = () => {
  const value = (process.env.HOUSEHOLD_CREATION || 'closed').trim().toLowerCase();
  return ['open', 'invite'].includes(value) ? value : 'closed';
};

/** E-mail addresses that run this server (the operator page), lower-cased. */
const operatorEmails = () => (process.env.OPERATOR_EMAILS || '')
  .split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);

/** Whether a host name can only be reached from a home or private network. */
function isPrivateHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h.includes(':')) return h === '::1' || /^(f[cd]|fe80)/.test(h);
  const ip = h.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  return !h.includes('.') || /\.(localhost|local|lan|internal|home\.arpa)$/.test(h);
}

const PRIVATE_ADDRESS = isPrivateHost(new URL(APP_URL).hostname);

// Sign-in methods. Read when used, so they can change under test.
const localSignIn = () => !/^(0|false|no|off)$/i.test((process.env.LOCAL_SIGN_IN || '').trim());

/** The single sign-on provider, or null when none is set up. */
function oidcSettings() {
  const env = (name) => (process.env[name] || '').trim();
  if (!env('OIDC_ISSUER')) return null;
  const issuer = env('OIDC_ISSUER');
  return {
    issuer,
    clientId: env('OIDC_CLIENT_ID'),
    clientSecret: env('OIDC_CLIENT_SECRET'),
    name: env('OIDC_NAME') || (/(^|\/\/)accounts\.google\.com/.test(issuer) ? 'Google' : 'single sign-on'),
  };
}

/** A message about unusable sign-in settings, or null. Checked at start-up. */
function signInProblem() {
  const oidc = oidcSettings();
  if (oidc && (!oidc.clientId || !oidc.clientSecret)) return 'OIDC_ISSUER is set but OIDC_CLIENT_ID or OIDC_CLIENT_SECRET is missing';
  if (oidc && !/^https?:\/\//.test(oidc.issuer)) return 'OIDC_ISSUER must be a web address';
  if (!oidc && !localSignIn()) return 'LOCAL_SIGN_IN is off and no OIDC provider is set up, so nobody could sign in';
  return null;
}

/** Where media lives and how much of it a household may keep. Read when used, so it can change under test. */
function mediaSettings() {
  const env = (name) => (process.env[name] || '').trim();
  const whole = (name, fallback) => {
    const n = Number(env(name) === '' ? fallback : env(name));
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
  };
  return {
    driver: env('MEDIA_DRIVER').toLowerCase() === 's3' ? 's3' : 'local',
    quotaBytes: whole('MEDIA_QUOTA_MB', 500) * 1024 * 1024,   // per household; 0 = unlimited
    maxHouseholds: whole('MAX_HOUSEHOLDS', 0),               // 0 = unlimited
    s3: {
      bucket: env('S3_BUCKET'), endpoint: env('S3_ENDPOINT'), region: env('S3_REGION') || 'auto',
      accessKeyId: env('S3_ACCESS_KEY_ID'), secretAccessKey: env('S3_SECRET_ACCESS_KEY'),
      pathStyle: !/^(0|false|no|off)$/i.test(env('S3_PATH_STYLE')),
    },
  };
}

/** A message about unusable media settings, or null. Checked at start-up. */
function mediaProblem() {
  const { driver, s3 } = mediaSettings();
  if (driver === 's3' && !(s3.bucket && s3.accessKeyId && s3.secretAccessKey)) {
    return 'MEDIA_DRIVER is s3 but S3_BUCKET, S3_ACCESS_KEY_ID or S3_SECRET_ACCESS_KEY is missing';
  }
  if (s3.endpoint && !/^https?:\/\//.test(s3.endpoint)) return 'S3_ENDPOINT must be a web address';
  return null;
}

/** OIDC_BUTTON=invite keeps the provider button off the plain sign-in screen. */
const providerButtonOnInviteOnly = () => process.env.OIDC_BUTTON === 'invite';

module.exports = { providerButtonOnInviteOnly, operatorEmails, mediaSettings, mediaProblem, PORT, APP_URL, PRIVATE_ADDRESS, isPrivateHost, householdCreation, localSignIn, oidcSettings, signInProblem };
