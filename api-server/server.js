const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { catalog, modelFor, migrateModel, suggestProvider, openAIChatOptions } = require('./ai-model-policy');

const app = express();
const PORT = process.env.PORT || 3900;

// ── Config ──
const API_SECRET = process.env.HUB_API_SECRET || '';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean);

app.use(helmet());
app.use(express.json({ limit: '1mb' }));
app.use(cors({
  origin: (origin, cb) => {
    // Allow Electron apps (no origin) and configured origins
    if (!origin || ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.includes(origin)) {
      cb(null, true);
    } else {
      cb(new Error('CORS blocked'));
    }
  },
}));

// ── Auth middleware ──
function auth(req, res, next) {
  if (!API_SECRET) return next(); // No secret = open (dev mode)
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (token !== API_SECRET) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

// ── Provider configs ──
const PROVIDERS = {
  claude: {
    name: 'Claude',
    baseUrl: 'https://api.anthropic.com/v1/messages',
    keyEnv: 'ANTHROPIC_API_KEY',
    defaultModel: modelFor('claude', 'standard'),
    models: [...new Set(Object.values(catalog.providers.claude))],
  },
  openai: {
    name: 'GPT',
    baseUrl: 'https://api.openai.com/v1/chat/completions',
    keyEnv: 'OPENAI_API_KEY',
    defaultModel: modelFor('openai', 'quick'),
    models: [...new Set(Object.values(catalog.providers.openai))],
  },
  venice: {
    name: 'Venice.ai',
    baseUrl: 'https://api.venice.ai/api/v1/chat/completions',
    keyEnv: 'VENICE_API_KEY',
    defaultModel: 'llama-3.3-70b',
    models: ['llama-3.3-70b', 'dolphin-2.9.2'],
  },
  gemini: {
    name: 'Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/models',
    keyEnv: 'GEMINI_API_KEY',
    defaultModel: 'gemini-2.5-flash',
    models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
  },
  perplexity: {
    name: 'Perplexity',
    baseUrl: 'https://api.perplexity.ai/chat/completions',
    keyEnv: 'PERPLEXITY_API_KEY',
    defaultModel: 'sonar-pro',
    models: ['sonar-pro', 'sonar', 'sonar-reasoning-pro', 'sonar-reasoning'],
  },
  groq: {
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1/chat/completions',
    keyEnv: 'GROQ_API_KEY',
    defaultModel: modelFor('groq', 'standard'),
    models: Object.values(catalog.providers.groq),
  },
};

// ══════════════════════════════════════
// ── Smart Router ──
// ══════════════════════════════════════
// Shared policy handles suggestions (not an authorization to send data).

// ── Route suggestion endpoint ──
app.post('/suggest-route', auth, (req, res) => {
  const { text } = req.body;
  if (!text) return res.json({ suggestion: null });
  const suggestion = suggestProvider(text);
  res.json({ suggestion });
});

// ══════════════════════════════════════
// ── Voice Transcription (Whisper) ──
// ══════════════════════════════════════
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

app.post('/transcribe', auth, upload.single('audio'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No audio file' });

  const openaiKey = process.env[PROVIDERS.openai.keyEnv];
  if (!openaiKey) return res.status(503).json({ error: 'OpenAI API key not configured (needed for Whisper)' });

  try {
    const formData = new FormData();
    formData.append('file', new Blob([req.file.buffer], { type: req.file.mimetype }), 'audio.webm');
    formData.append('model', 'whisper-1');
    formData.append('language', req.body?.language || ''); // auto-detect if empty

    const upstream = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${openaiKey}` },
      body: formData,
    });

    if (!upstream.ok) {
      const err = await upstream.text();
      return res.status(upstream.status).json({ error: err.slice(0, 500) });
    }

    const data = await upstream.json();
    res.json({ text: data.text || '' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Health check ──
app.get('/', (_req, res) => {
  res.json({ status: 'ok', service: 'ai-hub-api', version: '1.0.0' });
});

// ── List available providers and their status ──
app.get('/providers', auth, (_req, res) => {
  const result = {};
  for (const [id, cfg] of Object.entries(PROVIDERS)) {
    result[id] = {
      name: cfg.name,
      available: !!process.env[cfg.keyEnv],
      models: cfg.models,
      defaultModel: cfg.defaultModel,
    };
  }
  res.json(result);
});

// ══════════════════════════════════════
// ── Chat endpoint (SSE streaming) ──
// ══════════════════════════════════════
app.post('/chat', auth, async (req, res) => {
  const { provider = 'openai', model, messages, temperature, maxTokens, system } = req.body;

  const cfg = PROVIDERS[provider];
  if (!cfg) return res.status(400).json({ error: `Unknown provider: ${provider}` });

  const apiKey = process.env[cfg.keyEnv];
  if (!apiKey) return res.status(503).json({ error: `${cfg.name} API key not configured` });

  const useModel = migrateModel(provider, model || cfg.defaultModel);
  if (provider === 'venice' && /deepseek|qwen/i.test(useModel)) {
    return res.status(400).json({ error: 'Model excluded by default data-governance policy' });
  }

  // SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  try {
    if (provider === 'claude') {
      await streamClaude(res, apiKey, useModel, messages, system, temperature, maxTokens);
    } else if (provider === 'gemini') {
      await streamGemini(res, apiKey, useModel, messages, system, temperature, maxTokens);
    } else {
      // OpenAI-compatible: openai, grok, venice
      await streamOpenAI(res, cfg.baseUrl, apiKey, useModel, messages, system, temperature, maxTokens);
    }
  } catch (err) {
    const errMsg = err.message || 'Internal error';
    res.write(`data: ${JSON.stringify({ error: errMsg })}\n\n`);
  }

  res.write('data: [DONE]\n\n');
  res.end();
});

// ── OpenAI-compatible streaming (OpenAI, Grok, Venice.ai) ──
async function streamOpenAI(res, baseUrl, apiKey, model, messages, system, temperature, maxTokens) {
  const body = {
    model,
    messages: system ? [{ role: 'system', content: system }, ...messages] : messages,
    stream: true,
  };
  Object.assign(body, openAIChatOptions(baseUrl, model, temperature, maxTokens));

  const upstream = await fetch(baseUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });

  if (!upstream.ok) {
    const err = await upstream.text();
    throw new Error(`${upstream.status}: ${err.slice(0, 500)}`);
  }

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('data: ')) continue;
      const data = trimmed.slice(6);
      if (data === '[DONE]') return;

      try {
        const parsed = JSON.parse(data);
        const content = parsed.choices?.[0]?.delta?.content;
        if (content) {
          res.write(`data: ${JSON.stringify({ content })}\n\n`);
        }
      } catch (_) {}
    }
  }
}

// ── Claude API streaming ──
async function streamClaude(res, apiKey, model, messages, system, temperature, maxTokens) {
  const body = {
    model,
    messages,
    max_tokens: maxTokens || 4096,
    stream: true,
  };
  if (system) body.system = system;
  // Current Claude 5.x models may reject custom sampling arguments.
  if (temperature != null && !/^claude-(haiku|sonnet|opus)-5/.test(model)) body.temperature = temperature;

  const upstream = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  });

  if (!upstream.ok) {
    const err = await upstream.text();
    throw new Error(`${upstream.status}: ${err.slice(0, 500)}`);
  }

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('data: ')) continue;
      const data = trimmed.slice(6);

      try {
        const parsed = JSON.parse(data);
        if (parsed.type === 'content_block_delta' && parsed.delta?.text) {
          res.write(`data: ${JSON.stringify({ content: parsed.delta.text })}\n\n`);
        }
      } catch (_) {}
    }
  }
}

// ── Gemini API streaming ──
async function streamGemini(res, apiKey, model, messages, system, temperature, maxTokens) {
  const contents = messages.map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));

  const body = { contents };
  if (system) {
    body.systemInstruction = { parts: [{ text: system }] };
  }
  if (temperature != null || maxTokens) {
    body.generationConfig = {};
    if (temperature != null) body.generationConfig.temperature = temperature;
    if (maxTokens) body.generationConfig.maxOutputTokens = maxTokens;
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${apiKey}`;
  const upstream = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!upstream.ok) {
    const err = await upstream.text();
    throw new Error(`${upstream.status}: ${err.slice(0, 500)}`);
  }

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('data: ')) continue;
      const data = trimmed.slice(6);

      try {
        const parsed = JSON.parse(data);
        const text = parsed.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) {
          res.write(`data: ${JSON.stringify({ content: text })}\n\n`);
        }
      } catch (_) {}
    }
  }
}

// ── Start ──
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`AI Hub API running on port ${PORT}`);
    const available = Object.entries(PROVIDERS)
      .filter(([, cfg]) => process.env[cfg.keyEnv])
      .map(([, cfg]) => cfg.name);
    console.log(`Available providers: ${available.length > 0 ? available.join(', ') : '(none - add API keys)'}`);
  });
}

module.exports = app;
