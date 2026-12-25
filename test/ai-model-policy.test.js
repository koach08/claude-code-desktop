const { test } = require('node:test');
const assert = require('node:assert/strict');
const { modelFor, migrateModel, suggestProvider, openAIChatOptions } = require('../api-server/ai-model-policy');
test('Shared roles and exact legacy aliases', () => {
  assert.equal(modelFor('claude', 'quick'), 'claude-haiku-5-5');
  assert.equal(migrateModel('openai', 'gpt-4.1-mini'), 'gpt-6-luna');
  assert.equal(migrateModel('openai', 'gpt-4o-mini-transcribe'), 'gpt-4o-mini-transcribe');
  assert.equal(migrateModel('groq', 'llama-3.3-70b-versatile'), 'openai/gpt-oss-120b');
});
test('Sensitive or ambiguous suggestions do not auto-send', () => {
  assert.equal(suggestProvider('学生の成績をまとめて').auto, false);
  assert.notEqual(suggestProvider('著作権法の相談').provider, 'venice');
  assert.equal(suggestProvider('短い翻訳').model, 'gpt-6-luna');
  assert.equal(suggestProvider('検索して').auto, false);
});
test('GPT-6 request options and OpenAI-compatible isolation', () => {
  assert.deepEqual(openAIChatOptions('https://api.openai.com/v1/chat/completions', 'gpt-6-luna', 0.7, 100), { reasoning_effort:'none', max_completion_tokens:100 });
  assert.deepEqual(openAIChatOptions('https://api.groq.com/openai/v1/chat/completions', 'openai/gpt-oss-120b', 0.7, 100), { temperature:0.7, max_tokens:100 });
});
