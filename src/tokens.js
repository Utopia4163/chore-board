/**
 * tokens.js — random secrets for cookies and links; only their hash is stored.
 */

'use strict';

const crypto = require('crypto');

const newToken = () => crypto.randomBytes(32).toString('base64url');
const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

module.exports = { newToken, hashToken };
