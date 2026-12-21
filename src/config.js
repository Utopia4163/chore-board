/**
 * config.js — settings read from the environment.
 */

'use strict';

require('dotenv').config();

const PORT = Number(process.env.PORT) || 3000;

// The address people type to reach the app. Used to build absolute links.
const APP_URL = (process.env.APP_URL || `http://localhost:${PORT}`).trim().replace(/\/+$/, '');

module.exports = { PORT, APP_URL };
