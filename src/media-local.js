/**
 * media-local.js — media on local disk: DATA_DIR/media/<household>/<file>.
 */

'use strict';

const fs = require('fs');
const path = require('path');

module.exports = function localDriver(root) {
  const where = (key) => path.join(root, key);
  return {
    name: 'local',
    async put(key, body) {
      fs.mkdirSync(path.dirname(where(key)), { recursive: true });
      await fs.promises.writeFile(where(key), body);
    },
    /** { size, stream(start, end) } or null when there is no such file. */
    async open(key) {
      let stat;
      try { stat = await fs.promises.stat(where(key)); } catch { return null; }
      return { size: stat.size, stream: (start, end) => fs.createReadStream(where(key), { start, end }) };
    },
    async copy(from, to) {
      fs.mkdirSync(path.dirname(where(to)), { recursive: true });
      await fs.promises.copyFile(where(from), where(to));
    },
    async remove(key) { await fs.promises.rm(where(key), { force: true }); },
    /** Drop what is left of a household's folder. */
    async removeFolder(prefix) { await fs.promises.rm(where(prefix), { recursive: true, force: true }); },
  };
};
