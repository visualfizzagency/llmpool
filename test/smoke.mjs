// LLMPool smoke tests — real requests against the keyless starter pool.
// Run: node test/smoke.mjs   (starts its own server on a test port)
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 4149;
const BASE = `http://127.0.0.1:${PORT}`;
const home = mkdtempSync(join(tmpdir(), 'llmpool-test-'));
const server = spawn('node', ['src/server.js'], {
  env: { ...process.env, LLMPOOL_PORT: String(PORT), LLMPOOL_HOME: home },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`);
};

async function waitForHealth() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not start: ' + serverLog);
}

try {
  await waitForHealth();
  const status = await (await fetch(`${BASE}/api/status`)).json();
  const key = status.unifiedKey;
  check('status + unified key', Boolean(key?.startsWith('llmpool-')),
    `tokens today ≈ ${status.tokensAvailableToday.toLocaleString()}, keys added ${status.keysAdded}`);
  check('get-free-key links present',
    status.providers.filter((p) => !p.keyless).every((p) => p.keyUrl?.startsWith('https://')),
    status.providers.filter((p) => !p.keyless).map((p) => `${p.id}=${p.keyUrl}`).join(' '));

  const tiers = { S: 0, A: 0, B: 0 };
  status.providers.forEach((p) => tiers[p.tier]++);
  check('catalog 38 tiered 12/15/11', status.providers.length === 38 && tiers.S === 12 && tiers.A === 15 && tiers.B === 11,
    JSON.stringify(tiers));
  check('dead tiers absent, Cerebras relabelled',
    !status.providers.some((p) => /mistral|github/.test(p.id)) &&
    status.providers.find((p) => p.id === 'cerebras')?.tier === 'B' &&
    status.providers.find((p) => p.id === 'cerebras')?.cardRequired === true,
    'no Mistral/GitHub Models; Cerebras = Tier B, card-required trial');
  check('embeddings labelled, not in chat counter',
    status.providers.filter((p) => p.kind === 'embeddings').every((p) => p.kindLabel?.includes('Embeddings only')),
    status.providers.filter((p) => p.kind !== 'chat').map((p) => `${p.id}:${p.kind}`).join(' '));

  const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` };

  // 1. Zero-key OpenAI chat
  let t = Date.now();
  let res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ model: 'llmpool/auto', messages: [{ role: 'user', content: 'Reply with exactly: POOL-OK' }] }),
  });
  let data = await res.json();
  check('zero-key /v1/chat/completions', res.ok && Boolean(data.choices?.[0]?.message?.content),
    `${res.status} in ${((Date.now() - t) / 1000).toFixed(1)}s via ${res.headers.get('x-llmpool-routed-via')}, model ${data.model}, reply "${(data.choices?.[0]?.message?.content || '').slice(0, 60)}"`);

  // 2. Zero-key Anthropic messages (Claude Code surface)
  t = Date.now();
  res = await fetch(`${BASE}/v1/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': key },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5', max_tokens: 512,
      messages: [{ role: 'user', content: 'Reply with exactly: POOL-OK' }],
    }),
  });
  data = await res.json();
  check('zero-key /v1/messages', res.ok && data.type === 'message' && Boolean(data.content?.[0]?.text),
    `${res.status} in ${((Date.now() - t) / 1000).toFixed(1)}s, served by ${data.model}, reply "${(data.content?.[0]?.text || '').slice(0, 60)}"`);

  // 3. Streaming (OpenAI SSE)
  t = Date.now();
  res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ model: 'llmpool/auto', stream: true, messages: [{ role: 'user', content: 'Say hello in one short sentence.' }] }),
  });
  const sse = await res.text();
  const chunks = sse.split('\n').filter((l) => l.startsWith('data:') && !l.includes('[DONE]'));
  const streamedText = chunks.map((l) => {
    try { return JSON.parse(l.slice(5)).choices?.[0]?.delta?.content || ''; } catch { return ''; }
  }).join('');
  check('streaming', res.ok && sse.includes('[DONE]') && streamedText.length > 0,
    `${chunks.length} chunks in ${((Date.now() - t) / 1000).toFixed(1)}s, text "${streamedText.slice(0, 60)}"`);

  // 4. Anthropic streaming events
  res = await fetch(`${BASE}/v1/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': key },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5', max_tokens: 512, stream: true,
      messages: [{ role: 'user', content: 'Say hello in one short sentence.' }],
    }),
  });
  const anthropicSse = await res.text();
  check('anthropic streaming', res.ok && anthropicSse.includes('message_start') && anthropicSse.includes('message_stop'),
    `events: ${[...anthropicSse.matchAll(/event: (\w+)/g)].map((m) => m[1]).join(',')}`);

  // 5. Invalid key rejected live with human error
  res = await fetch(`${BASE}/api/keys`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ providerId: 'groq', apiKey: 'gsk_dummy_invalid_key_for_testing_123456' }),
  });
  data = await res.json();
  check('invalid key rejected', res.status === 422 && data.ok === false,
    `"${data.message}"`);

  // 6. Models list + auth guard
  res = await fetch(`${BASE}/v1/models`, { headers: auth });
  data = await res.json();
  check('/v1/models', res.ok && data.data.some((m) => m.id === 'llmpool/auto'),
    `${data.data.length} models listed`);
  res = await fetch(`${BASE}/v1/models`);
  check('auth guard', res.status === 401, `no key → ${res.status}`);

  // 7. Free image endpoint (keyless lanes may be rate-limited on shared IPs;
  //    either a real image or an honest human 503 is a pass, silence is not)
  t = Date.now();
  res = await fetch(`${BASE}/v1/images/generations`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ prompt: 'a small blue wave logo, minimal flat', size: '512x512' }),
  });
  data = await res.json();
  const imgOk = res.ok && Boolean(data.data?.[0]?.b64_json || data.data?.[0]?.url);
  const imgHonest = res.status === 503 && /free image/i.test(data.error?.message || '');
  check('free image endpoint', imgOk || imgHonest,
    imgOk ? `image via ${res.headers.get('x-llmpool-routed-via')} in ${((Date.now() - t) / 1000).toFixed(1)}s`
          : `honest 503 in ${((Date.now() - t) / 1000).toFixed(1)}s: "${(data.error?.message || '').slice(0, 120)}"`);

  // 8. Logo + tutorials in UI
  res = await fetch(`${BASE}/assets/logo.svg`);
  check('logo asset', res.ok && (res.headers.get('content-type') || '').includes('svg'), `${res.status}`);
  const html = await (await fetch(`${BASE}/`)).text();
  check('connect tutorials', html.includes('Step-by-step tutorial') && html.includes('Roo Code') && html.includes('Windsurf') && html.includes('Common mistake'),
    '8 tools with expandable tutorials');
  check('one-click claude UI + tutorial section',
    html.includes('Connect Claude Code') && html.includes('Open Claude Code') && html.includes('TUTORIAL_VIDEO_URL'),
    '2-click hero + tutorial placeholder');
  check('claude desktop gateway card',
    html.includes('Claude Desktop app') && html.includes('Enable Developer Mode')
      && html.includes('Configure Third-Party Inference') && html.includes('desktopBaseUrl')
      && html.includes('desktopGatewayKey') && html.includes('does <b>not</b> read'),
    'desktop Code tab gateway steps + copy buttons');
  const claudeStatus = await (await fetch(`${BASE}/api/claude/status`)).json();
  check('claude status endpoint', claudeStatus.ok === true && typeof claudeStatus.installed === 'boolean'
    && Boolean(claudeStatus.install?.command), `installed=${claudeStatus.installed} connected=${claudeStatus.connected}`);
  const health = await (await fetch(`${BASE}/health`)).json();
  check('health version', health.version === '0.2.4', health.version);
} catch (err) {
  check('suite', false, err.message);
} finally {
  server.kill();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
