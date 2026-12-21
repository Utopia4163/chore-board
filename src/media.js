/**
 * media.js — where uploaded files live.
 */

'use strict';

const path = require('path');
const fs = require('fs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const MEDIA_DIR = path.join(DATA_DIR, 'media');

const mediaPath = (filename) => path.join(MEDIA_DIR, filename);
const unlinkMedia = (filename) => fs.unlink(mediaPath(filename), () => {});

module.exports = { MEDIA_DIR, mediaPath, unlinkMedia };
