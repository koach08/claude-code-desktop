'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const local = require('../api-server/local-llm');
test('local-only route, explicit opt-in and failure paths', async () => {
  const messages = [{ role: 'user', content: '公開情報を整理' }];
  const old = process.env.KOACH_LOCAL_LLM_ENABLED;
  let calls = [], variant = 'ok';
  const server = http.createServer((req, res) => {
    calls.push(req.url);
    if (variant === 'redirect') { res.writeHead(302, { Location: 'https://example.com' }); res.end(); return; }
    if (req.url === '/api/tags') {
      res.end(JSON.stringify({ models: variant === 'remote' ? [{ name: local.MODEL, remote_host: 'example.com' }] : [{ name: local.MODEL }] })); return;
    }
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      assert.equal(JSON.parse(body).model, local.MODEL);
      assert.equal(JSON.parse(body).stream, false);
      assert.equal(JSON.parse(body).options.num_ctx, 8192);
      res.end(JSON.stringify({ model: local.MODEL, done: true, done_reason: variant === 'partial' ? 'length' : 'stop', message: { role: 'assistant', content: '要約', thinking: 'hidden' } }));
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const original = http.request;
  http.request = (options, cb) => {
    assert.equal(options.hostname, '127.0.0.1');
    assert.equal(options.port, 11434);
    return original({ ...options, port: server.address().port }, cb);
  };
  try {
    process.env.KOACH_LOCAL_LLM_ENABLED = '0';
    assert.equal((await local.status()).available, false);
    await assert.rejects(local.chat({ messages }));
    assert.deepEqual(calls, []);
    process.env.KOACH_LOCAL_LLM_ENABLED = '1';
    await assert.rejects(local.chat({ messages, model: 'other' }));
    await assert.rejects(local.chat({ messages: [{role:'user',content:'あ'.repeat(3000)}] }));
    await assert.rejects(local.chat({ messages: [{role:'user',content:'x', images:[]}] }));
    assert.deepEqual(calls, []);
    assert.equal(await local.chat({ messages }), '要約');
    assert.deepEqual(calls, ['/api/tags','/api/chat']);
    variant = 'remote'; calls = [];
    await assert.rejects(local.chat({ messages }));
    assert.deepEqual(calls, ['/api/tags']);
    variant = 'redirect'; calls = [];
    await assert.rejects(local.chat({ messages }));
    assert.deepEqual(calls, ['/api/tags']);
    variant = 'partial'; calls = [];
    await assert.rejects(local.chat({ messages }));
    assert.deepEqual(calls, ['/api/tags','/api/chat']);
  } finally {
    http.request = original;
    if (old === undefined) delete process.env.KOACH_LOCAL_LLM_ENABLED; else process.env.KOACH_LOCAL_LLM_ENABLED = old;
    await new Promise(resolve => server.close(resolve));
  }
});
