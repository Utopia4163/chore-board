import http from 'node:http';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
const require = createRequire(import.meta.url);

// Neon injects AWS_* for the branch bucket; the app reads S3_*.
process.env.S3_ENDPOINT ||= process.env.AWS_ENDPOINT_URL_S3;
process.env.S3_ACCESS_KEY_ID ||= process.env.AWS_ACCESS_KEY_ID;
process.env.S3_SECRET_ACCESS_KEY ||= process.env.AWS_SECRET_ACCESS_KEY;
process.env.S3_REGION ||= process.env.AWS_REGION;

const { app, migrate } = require('./app/lib/app.cjs');
const ready = (async () => {
  await migrate();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return server.address().port;
})();

export default {
  async fetch(request) {
    const port = await ready;
    const url = new URL(request.url);
    const headers = Object.fromEntries(request.headers);
    headers.host = url.host;
    headers['x-forwarded-proto'] = 'https';
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: request.method, path: url.pathname + url.search, headers }, (res) => {
        const out = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          if (!/^(connection|keep-alive|transfer-encoding)$/i.test(res.rawHeaders[i])) out.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
        }
        const empty = request.method === 'HEAD' || [204, 304].includes(res.statusCode);
        if (empty) res.resume();
        resolve(new Response(empty ? null : Readable.toWeb(res), { status: res.statusCode, headers: out }));
      });
      req.on('error', reject);
      if (request.body) Readable.fromWeb(request.body).pipe(req); else req.end();
    });
  },
};
