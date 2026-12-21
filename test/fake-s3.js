'use strict';

// A small in-memory S3 look-alike (path style: /bucket/key) for tests: PUT, copy, GET with Range, HEAD, DELETE.
// It does not check signatures.

const http = require('http');

async function startFakeS3() {
  const objects = new Map(); // "bucket/key" → { body, type }
  const server = http.createServer((req, res) => {
    const id = decodeURIComponent(new URL(req.url, 'http://x').pathname.slice(1));
    const done = (status, headers = {}, body = '') => { res.writeHead(status, headers); res.end(body); };
    const notFound = () => done(404, { 'content-type': 'application/xml' },
      '<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>missing</Message></Error>');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'PUT') {
        const source = req.headers['x-amz-copy-source'];
        if (source) {
          const from = objects.get(decodeURIComponent(source).replace(/^\//, ''));
          if (!from) return notFound();
          objects.set(id, from);
          return done(200, { 'content-type': 'application/xml' }, '<?xml version="1.0"?><CopyObjectResult><ETag>"x"</ETag></CopyObjectResult>');
        }
        objects.set(id, { body: Buffer.concat(chunks), type: req.headers['content-type'] });
        return done(200, { etag: '"x"' });
      }
      if (req.method === 'DELETE') { objects.delete(id); return done(204); }
      const o = objects.get(id);
      if (!o) return req.method === 'HEAD' ? done(404) : notFound();
      const headers = { 'content-type': o.type || 'application/octet-stream', 'accept-ranges': 'bytes', etag: '"x"' };
      if (req.method === 'HEAD') return done(200, { ...headers, 'content-length': o.body.length });
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      if (!m) return done(200, { ...headers, 'content-length': o.body.length }, o.body);
      const start = Number(m[1]); const end = m[2] === '' ? o.body.length - 1 : Math.min(Number(m[2]), o.body.length - 1);
      return done(206, { ...headers, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${o.body.length}` }, o.body.subarray(start, end + 1));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    keys: (bucket) => [...objects.keys()].filter((k) => k.startsWith(`${bucket}/`)).map((k) => k.slice(bucket.length + 1)),
    stop: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

module.exports = { startFakeS3 };
