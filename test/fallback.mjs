// Fallback tests: mocked providers, no network. The pool must still
// answer when the first lane dies, is slow, or returns an empty reply —
// in both non-streaming and streaming modes.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
process.env.LLMPOOL_HOME = mkdtempSync(tmpdir() + '/llmpool-fallback-');
process.env.LLMPOOL_HEDGE_MS = '100'; // exercise hedging without waiting 8s

const realFetch = globalThis.fetch;
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json' },
});
const chatJson = (model, content) => json({
  id: 'test', model,
  choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
});
const sse = (body) => new Response(body, {
  status: 200, headers: { 'Content-Type': 'text/event-stream' },
});
const chunk = (model, delta, finish = null) =>
  `data: ${JSON.stringify({ model, choices: [{ delta, finish_reason: finish }] })}\n\n`;

globalThis.fetch = async (url, opts) => {
  const host = String(url);
  const body = JSON.parse(opts.body);
  const prompt = body.messages?.at(-1)?.content || '';
  const isKilo = host.includes('api.kilo.ai');
  const isOvh = host.includes('ovh.net');

  if (prompt === 'hi') { // scenario 1: Kilo dead, OVH answers
    if (isKilo) throw new TypeError('fetch failed: connect ECONNREFUSED');
    if (isOvh) return chatJson('gpt-oss-20b', 'POOL-OK from backup');
  }
  if (prompt === 'empty-test') { // scenario 2: Kilo 200 but empty content
    if (isKilo) return chatJson('kilo-auto/free', '');
    if (isOvh) return chatJson('gpt-oss-20b', 'POOL-OK after empty');
  }
  if (prompt === 'stream-slow') { // scenario 3: Kilo hangs, hedge to OVH stream
    if (isKilo) {
      return new Promise((_, reject) => {
        const t = setTimeout(() => reject(new TypeError('too late')), 5000);
        opts.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
      });
    }
    if (isOvh) return sse(chunk('gpt-oss-20b', { content: 'streamed ' }) +
      chunk('gpt-oss-20b', { content: 'POOL-OK' }, 'stop') + 'data: [DONE]\n\n');
  }
  if (prompt === 'stream-empty') { // scenario 4: reasoning-only stream, then
    // OVH stream whose final chunk has no trailing newline and no [DONE]
    if (isKilo) return sse(chunk('kilo-auto/free', { reasoning: 'thinking…' }) + 'data: [DONE]\n\n');
    if (isOvh) return sse(chunk('gpt-oss-20b', { content: 'tail ' }) +
      `data: ${JSON.stringify({ model: 'gpt-oss-20b', choices: [{ delta: { content: 'POOL-OK' }, finish_reason: 'stop' }] })}`);
  }
  if (host.includes('pollinations')) return json({ error: 'rate limited' }, 429);
  return realFetch(url, opts);
};

const { routeChat } = await import('../src/router.js');
const { AnthropicStream, openAIToAnthropic } = await import('../src/anthropic.js');

let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`);
};

// 1. Dead first provider -> backup answers, fast.
let started = Date.now();
let r = await routeChat({ model: 'llmpool/auto', messages: [{ role: 'user', content: 'hi' }] });
check('fallback dead lane',
  r.data.choices[0].message.content.includes('POOL-OK') && r.provider.id === 'ovh' && Date.now() - started < 20000,
  `Kilo dead → ${r.provider.name} in ${Date.now() - started}ms; failures: ${r.failures.join('; ')}`);

// 2. Empty 200 from first provider -> backup answers.
r = await routeChat({ model: 'llmpool/auto', messages: [{ role: 'user', content: 'empty-test' }] });
check('fallback empty reply',
  r.data.choices[0].message.content.includes('POOL-OK') && r.provider.id === 'ovh',
  `Kilo empty → ${r.provider.name}; failures: ${r.failures.join('; ')}`);

// 3. Slow streaming lane -> hedged backup stream wins, [DONE] exactly once.
started = Date.now();
let chunks = [];
r = await routeChat(
  { model: 'llmpool/auto', stream: true, messages: [{ role: 'user', content: 'stream-slow' }] },
  { onStreamChunk: (c) => chunks.push(c) },
);
const text3 = chunks.filter((c) => c !== '[DONE]')
  .map((c) => c.choices?.[0]?.delta?.content || '').join('');
check('streaming hedge',
  r.provider.id === 'ovh' && text3 === 'streamed POOL-OK' &&
    chunks.filter((c) => c === '[DONE]').length === 1 && Date.now() - started < 3000,
  `Kilo hung → ${r.provider.name} streamed "${text3}" in ${Date.now() - started}ms`);

// 4. Reasoning-only stream falls back; unterminated tail chunk is flushed
//    and a missing [DONE] is synthesised.
chunks = [];
r = await routeChat(
  { model: 'llmpool/auto', stream: true, messages: [{ role: 'user', content: 'stream-empty' }] },
  { onStreamChunk: (c) => chunks.push(c) },
);
const text4 = chunks.filter((c) => c !== '[DONE]')
  .map((c) => c.choices?.[0]?.delta?.content || '').join('');
check('streaming empty + tail flush',
  r.provider.id === 'ovh' && text4 === 'tail POOL-OK' &&
    chunks.filter((c) => c === '[DONE]').length === 1,
  `Kilo reasoning-only → ${r.provider.name} streamed "${text4}", DONE synthesised`);

// 5. Anthropic translator names the served model and closes cleanly;
//    array-shaped OpenAI content converts to a text block.
let events = '';
const translator = new AnthropicStream((s) => (events += s), 'llmpool/auto');
translator.chunk({ model: 'real/served-model', choices: [{ delta: { content: 'hello' }, finish_reason: 'stop' }] });
translator.chunk('[DONE]');
const converted = openAIToAnthropic(
  { model: 'm', choices: [{ message: { content: [{ type: 'text', text: 'array hello' }] }, finish_reason: 'stop' }] },
  'm',
);
check('anthropic translator',
  events.includes('"model":"real/served-model"') && events.includes('event: message_stop') &&
    converted.content[0].text === 'array hello',
  'served model named, message_stop emitted, array content handled');

process.exit(failed ? 1 : 0);
