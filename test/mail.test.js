'use strict';

// Invitations are emailed through an HTTP mail API when one is set.

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { mailConfigured, sendMail } = require('../src/mail');

test('sends the message with the token, and reports failure without throwing', async () => {
  let seen; let status = 202;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen = { auth: req.headers.authorization, body: JSON.parse(raw) };
    res.writeHead(status); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    assert.strictEqual(mailConfigured(), false);
    Object.assign(process.env, {
      MAIL_API_URL: `http://127.0.0.1:${server.address().port}/send`, MAIL_API_TOKEN: 'k', MAIL_FROM: 'a@x.test', MAIL_REPLY_TO: 'b@x.test',
    });
    assert.strictEqual(mailConfigured(), true);
    const message = { to: 'pat@x.test', subject: 'Hi', text: 'Link' };
    assert.strictEqual(await sendMail(message), true);
    assert.deepStrictEqual(seen, { auth: 'Bearer k', body: { from: 'a@x.test', ...message, reply_to: 'b@x.test' } });
    status = 500;
    assert.strictEqual(await sendMail(message), false);
  } finally {
    for (const k of ['MAIL_API_URL', 'MAIL_API_TOKEN', 'MAIL_FROM', 'MAIL_REPLY_TO']) delete process.env[k];
    server.close();
  }
  process.env.MAIL_API_URL = 'http://127.0.0.1:1/send';
  assert.strictEqual(await sendMail({ to: 'a', subject: 'b', text: 'c' }), false);
  delete process.env.MAIL_API_URL;
});
