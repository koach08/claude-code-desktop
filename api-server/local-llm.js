'use strict';
// Only the desktop main process calls this adapter. No remote Hub endpoint.
const http = require('node:http');
const { catalog } = require('./ai-model-policy');
const policy = catalog.localCandidates['llm-jp'];
const MODEL = policy.model;
const enabled = () => process.env[policy.enabledEnv] === '1';
const MAX_RESPONSE = 256 * 1024;
function request(method, path, body, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('ローカルモデルの接続または応答に失敗しました。'));
    const req = http.request({ hostname: '127.0.0.1', port: 11434, method, path,
      agent: false, headers: { 'Content-Type': 'application/json' } }, res => {
      if (res.statusCode !== 200) { res.destroy(); fail(); return; }
      let size = 0;
      const chunks = [];
      res.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_RESPONSE) { res.destroy(); fail(); }
        else chunks.push(chunk);
      });
      res.on('error', fail);
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (_) { fail(); }
      });
    });
    const timer = setTimeout(() => { req.destroy(); fail(); }, timeout);
    req.on('error', fail);
    req.on('close', () => clearTimeout(timer));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
async function status() {
  let available = false;
  if (enabled()) {
    try {
      const data = await request('GET', '/api/tags');
      available = Array.isArray(data?.models) && data.models.some(m => m?.name === MODEL && !m.remote_model && !m.remote_host);
    } catch (_) {}
  }
  return { name: policy.name, available, enabled: enabled(), models: [MODEL], defaultModel: MODEL, localOnly: true };
}
async function chat({ model = MODEL, messages, system = '' }) {
  if (!enabled()) throw new Error('ローカルモデルは無効です。');
  if (model && model !== MODEL) throw new Error('許可されたローカルモデルではありません。');
  if (!Array.isArray(messages) || !messages.length || messages.length > 24 || typeof system !== 'string' ||
      messages.some(m => !m || Object.keys(m).length !== 2 || !['user', 'assistant'].includes(m.role) || typeof m.content !== 'string')
      || messages.at(-1).role !== 'user' || !messages.at(-1).content.trim()) throw new Error('テキストの会話のみ対応しています。');
  const clean = system ? [{ role: 'system', content: system }, ...messages] : messages;
  if (clean.reduce((n, m) => n + Buffer.byteLength(m.content), 0) > policy.maxInputBytes)
    throw new Error('入力が長すぎます。会話を分けてください。');
  if (!(await status()).available) throw new Error('モデルが未導入、またはOllamaが停止しています。');
  const data = await request('POST', '/api/chat', { model: MODEL, messages: clean, stream: false,
    options: { num_ctx: policy.contextTokens, num_predict: policy.maxOutputTokens }, keep_alive: '1m' }, policy.timeoutSeconds * 1000);
  const msg = data?.message;
  if (data?.model !== MODEL || data?.done !== true || data?.done_reason !== 'stop' || msg?.role !== 'assistant' ||
      msg.tool_calls?.length || typeof msg?.content !== 'string' || !msg.content.trim())
    throw new Error('ローカル応答が不完全です。入力を短くして再試行してください。');
  return msg.content;
}
module.exports = { MODEL, status, chat };
