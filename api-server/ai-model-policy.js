'use strict';
const catalog = require('./ai-model-catalog.json');
const modelFor = (provider, role) => catalog.providers[provider][role];
const migrateModel = (provider, model) => catalog.aliases[provider]?.[model] ?? model;

// A suggestion is not permission to transmit data. External services are never
// chosen automatically by words alone; the caller can explicitly select one.
function suggestProvider(text) {
  const t = String(text || '');
  if (/学生|成績|個人情報|家族|患者|機密|未公開|秘密|法的|legal|著作権|copyright|訴訟|裁判|NSFW|本音|グレー/i.test(t)) {
    return { provider: 'claude', model: modelFor('claude', 'standard'), reason: '機密性を確認し、許可済みのサービスだけを手動選択', auto: false };
  }
  if (/論文|paper|研究|research|科研費|執筆|draft|設計|design|refactor|言語教育/i.test(t)) {
    return { provider: 'claude', model: modelFor('claude', 'standard'), reason: '文章・設計は標準モデルから', auto: false };
  }
  if (/調べ|検索|search|最新|ニュース|引用|cite|fact.?check/i.test(t)) {
    return { provider: 'perplexity', reason: '公開情報検索。旧Sonarの接続方式は要確認', auto: false };
  }
  if (/翻訳|translate|要約|summarize|説明|簡単|手短|ちょっと/i.test(t)) {
    return { provider: 'openai', model: modelFor('openai', 'quick'), reason: '低コストな定型作業', auto: false };
  }
  return null;
}
function openAIChatOptions(baseUrl, model, temperature, maxTokens) {
  const options = {};
  const openai = baseUrl === 'https://api.openai.com/v1/chat/completions';
  const newer = openai && (/^gpt-[5-9](?:[.\-]|$)|^o[134](?:-|$)/.test(model));
  if (newer) {
    if (model === modelFor('openai', 'quick')) options.reasoning_effort = 'none';
    if (maxTokens) options.max_completion_tokens = maxTokens;
  } else {
    if (temperature != null) options.temperature = temperature;
    if (maxTokens) options.max_tokens = maxTokens;
  }
  return options;
}
module.exports = { catalog, modelFor, migrateModel, suggestProvider, openAIChatOptions };
