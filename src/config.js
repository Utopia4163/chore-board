/**
 * config.js — settings read from the environment.
 */

'use strict';

require('dotenv').config();

const PORT = Number(process.env.PORT) || 3000;

// The address people type to reach the app. Used to build absolute links.
const APP_URL = (process.env.APP_URL || `http://localhost:${PORT}`).trim().replace(/\/+$/, '');

// Who may make a new household after the first: 'closed' (nobody) or 'open'.
const householdCreation = () => {
  const value = (process.env.HOUSEHOLD_CREATION || 'closed').trim().toLowerCase();
  return value === 'open' ? 'open' : 'closed';
};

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

module.exports = { PORT, APP_URL, PRIVATE_ADDRESS, isPrivateHost, householdCreation, localSignIn, oidcSettings, signInProblem };
