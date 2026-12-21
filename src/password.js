/**
 * password.js — scrypt password hashing (Node's own crypto, no dependency).
 */

'use strict';

const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);
const N = 2 ** 15;
const R = 8;
const P = 1;
const MIN_LENGTH = 10;
const MAX_LENGTH = 200;

const derive = (password, salt, n, r, p) =>
  scrypt(password.normalize('NFKC'), salt, 32, { N: n, r, p, maxmem: 128 * 1024 * 1024 });

const validPassword = (value) =>
  typeof value === 'string' && value.length >= MIN_LENGTH && value.length <= MAX_LENGTH;

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await derive(password, salt, N, R, P);
  return ['scrypt', N, R, P, salt.toString('base64'), key.toString('base64')].join('$');
}

// Checked when there is no such account, so the answer takes just as long.
let dummy;

async function verifyPassword(password, stored) {
  const usable = typeof password === 'string' && password.length <= MAX_LENGTH;
  const hash = stored || await (dummy ||= hashPassword(crypto.randomBytes(16).toString('hex')));
  const [, n, r, p, salt, key] = hash.split('$');
  const actual = await derive(usable ? password : '', Buffer.from(salt, 'base64'), Number(n), Number(r), Number(p));
  return crypto.timingSafeEqual(actual, Buffer.from(key, 'base64')) && usable && Boolean(stored);
}

module.exports = { MIN_LENGTH, validPassword, hashPassword, verifyPassword };
