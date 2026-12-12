// Router core: pick a provider, call it, fall back fast on failure.
// Design rules learned from competitors' mistakes:
//  - First request must succeed: keyless starter pool is always in the chain.
//  - Never hang: per-attempt timeout + overall budget, human error at the end.
//  - Validate keys live on paste; never silently accept a bad key.
//  - Strip upstream reasoning blobs before they reach the client.
import { PROVIDERS, providerById } from './providers.js';
import * as store from './store.js';

const ATTEMPT_TIMEOUT_MS = 30000; // streaming: to first byte (Kilo reasoning lane is slow to first token)
const NONSTREAM_TIMEOUT_MS = 60000; // per attempt, non-streaming
// Start the next provider if this one is slow. Env override exists so tests
// can exercise hedging without waiting 8s (and for local tuning).
const HEDGE_MS = Number(process.env.LLMPOOL_HEDGE_MS || 8000);
const BUDGET_MS = 60000; // overall cap before giving a human error
const STREAM_STALL_MS = 30000; // streaming: max gap between bytes before giving up on a lane
// Cooldowns are per provider+model, not per provider: anonymous limits are
// per-model (that is why multi-model keyless providers rotate), so one
// model hitting 429 must not bench the provider's other models.
const cooldowns = new Map(); // `${providerId}:${model}` -> until timestamp
const cooldownKey = (provider, model) => `${provider.id}:${model}`;
const isCooling = (provider, model) => (cooldowns.get(cooldownKey(provider, model)) || 0) > Date.now();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function configuredProviders() {
  return PROVIDERS
    .filter((p) => p.kind === 'chat' && p.baseUrl && p.models.length)
    .filter((p) => p.keyless || store.hasKey(p.id))
    // Experimental providers join only when the user explicitly enables them.
    .filter((p) => p.tier !== 'B' || store.isEnabled(p.id))
    .sort((a, b) => a.chainOrder - b.chainOrder);
}

function baseUrlFor(provider) {
  let url = provider.baseUrl;
  if (provider.needsAccountId) {
    const entry = store.getKey(provider.id);
    url = url.replace('{accountId}', entry?.accountId || '');
  }
  return url;
}

function authHeaders(provider) {
  const headers = { 'Content-Type': 'application/json' };
  if (!provider.keyless) {
    const entry = store.getKey(provider.id);
    if (entry?.apiKey) headers.Authorization = `Bearer ${entry.apiKey}`;
  }
  if (provider.id === 'openrouter') {
    headers['HTTP-Referer'] = 'https://github.com/visualfizzagency/llmpool';
    headers['X-Title'] = 'LLMPool';
  }
  return headers;
}

// Rotated model order for a provider (per-model anonymous limits).
function rotatedModels(provider) {
  const entry = provider.keyless ? null : store.getKey(provider.id);
  if (entry?.model) return [entry.model];
  const idx = provider.models.length > 1
    ? Math.floor(Date.now() / 30000) % provider.models.length
    : 0;
  return provider.models.map((_, i) => provider.models[(idx + i) % provider.models.length]);
}

// First model not in cooldown, or null when every model is cooling down.
function pickModel(provider) {
  return rotatedModels(provider).find((m) => !isCooling(provider, m)) || null;
}

function modelFor(provider) {
  return pickModel(provider) || rotatedModels(provider)[0];
}

// Build the attempt list for a chain: one attempt per provider on a
// non-cooling model, plus extra Kilo lanes. Kilo latency varies 1s-58s by
// routed model and its 200/hr anonymous budget allows racing, so both free
// Kilo models get an attempt. Cooling providers are noted in `failures`
// (unless they are the only option — then we try anyway).
function buildAttempts(chain, failures) {
  const attempts = [];
  for (const provider of chain) {
    const model = pickModel(provider);
    if (!model && chain.length > 1) {
      failures.push(`${provider.name} is cooling down after hitting its free limit`);
      continue;
    }
    attempts.push({ provider, modelOverride: model || rotatedModels(provider)[0] });
  }
  const kilo = attempts.find((a) => a.provider.id === 'kilo')?.provider;
  if (kilo) {
    for (const model of kilo.models) {
      if (!isCooling(kilo, model)) attempts.push({ provider: kilo, modelOverride: model });
    }
  }
  return attempts;
}

// Reasoning models burn small max_tokens on thinking and return empty
// content. Raise tiny caps so the user actually gets an answer.
function normaliseBody(body, model, provider) {
  const out = { ...body, model };
  if (!out.max_tokens || out.max_tokens < 1024) out.max_tokens = 1024;
  delete out.max_completion_tokens;
  // Kilo's free auto lane routes to reasoning models that think for ~55s
  // before answering a trivial prompt. Excluding reasoning measured
  // 55s -> 0.9s (12 Dec 2026). Only send these params where supported.
  if (provider?.id === 'kilo' || provider?.id === 'openrouter') {
    out.reasoning = { exclude: true };
    out.include_reasoning = false;
  }
  return out;
}

function sanitiseMessage(msg) {
  if (!msg || typeof msg !== 'object') return msg;
  const { reasoning, reasoning_details, ...rest } = msg;
  return rest;
}

function sanitiseChunk(chunk) {
  if (!chunk?.choices) return chunk;
  for (const choice of chunk.choices) {
    if (choice.delta) choice.delta = sanitiseMessage(choice.delta);
    if (choice.message) choice.message = sanitiseMessage(choice.message);
  }
  return chunk;
}

class ProviderError extends Error {
  constructor(provider, status, detail) {
    super(detail);
    this.provider = provider;
    this.status = status;
  }
}

async function callProvider(provider, body, { stream, signal: outerSignal, modelOverride } = {}) {
  const url = `${baseUrlFor(provider)}/chat/completions`;
  const model = modelOverride || modelFor(provider);
  const controller = new AbortController();
  if (outerSignal) {
    if (outerSignal.aborted) controller.abort();
    else outerSignal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  const timeout = setTimeout(
    () => controller.abort(),
    stream ? ATTEMPT_TIMEOUT_MS : NONSTREAM_TIMEOUT_MS,
  );
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: authHeaders(provider),
      body: JSON.stringify(normaliseBody({ ...body, stream }, model, provider)),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timeout);
    const timedOut = err.name === 'AbortError';
    throw new ProviderError(
      provider,
      timedOut ? 408 : 0,
      timedOut ? `${provider.name} took too long to answer` : `${provider.name} could not be reached`,
    );
  }
  if (!res.ok) {
    clearTimeout(timeout);
    let detail = '';
    try { detail = (await res.text()).slice(0, 300); } catch {}
    if (res.status === 429 || res.status === 402) cooldowns.set(cooldownKey(provider, model), Date.now() + 60000);
    throw new ProviderError(provider, res.status, detail || `HTTP ${res.status}`);
  }
  return { res, model, clearTimer: () => clearTimeout(timeout), abort: () => controller.abort() };
}

function humanReason(err) {
  const name = err.provider?.name || 'A provider';
  if (err.status === 429 || err.status === 402) return `${name} hit its free limit`;
  if (err.status === 401 || err.status === 403) return `${name} rejected the saved key`;
  if (err.status === 408) return `${name} was too slow`;
  if (err.empty) return `${name} returned an empty reply`;
  if (err.status >= 500) return `${name} had a server error`;
  return `${name} failed (${err.status || 'network'})`;
}

function emptyReplyError(provider) {
  const err = new ProviderError(provider, 502, `${provider.name} returned an empty reply`);
  err.empty = true;
  return err;
}

// A 200 with no text and no tool calls (reasoning models that burn the
// token cap thinking) is a failure, not an answer — fall back instead of
// handing the client an empty completion.
function hasUsableContent(message) {
  if (!message) return false;
  if (message.tool_calls?.length) return true;
  const content = message.content;
  if (typeof content === 'string') return content.trim().length > 0;
  if (Array.isArray(content)) {
    return content.some((part) => (typeof part === 'string' ? part : part?.text || '').trim());
  }
  return false;
}

function poolExhaustedError(failures) {
  const err = new Error(
    `No free model could answer right now. ${failures.join('; ')}. ` +
    'Wait a minute and try again, or add another free key in Providers to grow your pool.');
  err.status = 503;
  err.failures = failures;
  return err;
}

// Resolve which providers to try for a requested model name.
export function chainFor(requestedModel) {
  const all = configuredProviders();
  if (!requestedModel || requestedModel === 'llmpool/auto' || requestedModel === 'auto') return all;
  // Claude model names from Claude Code map to the full pool. Answers come
  // from free models — the response always names the model that served it.
  if (/^claude[-_]/i.test(requestedModel)) return all;
  const direct = all.filter(
    (p) => p.id === requestedModel || p.models.includes(requestedModel) ||
      requestedModel.startsWith(`${p.id}/`),
  );
  return direct.length ? direct : all;
}

export async function routeChat(body, { onStreamChunk } = {}) {
  const chain = chainFor(body.model);
  const started = Date.now();
  const failures = [];
  if (body.stream) return routeChatStream(body, chain, started, failures, onStreamChunk);
  return routeChatOnce(body, chain, started, failures);
}

// Non-streaming: hedged routing. A slow provider (Kilo was observed at
// 56s) must not make the first request feel broken: start the next attempt
// after HEDGE_MS or on failure; first usable success wins, losers abort.
function routeChatOnce(body, chain, started, failures) {
  const attempts = buildAttempts(chain, failures);
  return new Promise((resolve, reject) => {
    let idx = 0, settled = false, pending = 0;
    const controllers = [];
    const finishErr = () => {
      if (settled) return; settled = true;
      reject(poolExhaustedError(failures));
    };
    const launch = () => {
      if (settled || idx >= attempts.length) { if (!pending) finishErr(); return; }
      if (Date.now() - started > BUDGET_MS && failures.length) { if (!pending) finishErr(); return; }
      const { provider, modelOverride } = attempts[idx++];
      const controller = new AbortController();
      controllers.push(controller);
      pending++;
      const hedge = setTimeout(launch, HEDGE_MS);
      (async () => {
        try {
          const { res, model, clearTimer } = await callProvider(provider, body, { stream: false, signal: controller.signal, modelOverride });
          let data;
          try { data = await res.json(); } catch { throw emptyReplyError(provider); }
          clearTimer();
          if (!hasUsableContent(data.choices?.[0]?.message)) throw emptyReplyError(provider);
          if (settled) return;
          settled = true; clearTimeout(hedge);
          controllers.forEach((c) => { try { c.abort(); } catch {} });
          const usage = data.usage || {};
          store.recordUsage(provider.id, usage.prompt_tokens, usage.completion_tokens);
          store.recordActivity({
            provider: provider.name, model: data.model || model, ok: true,
            ms: Date.now() - started,
            tokens: (usage.prompt_tokens || 0) + (usage.completion_tokens || 0),
            switched: failures.length > 0 || idx > 1,
          });
          data.choices = (data.choices || []).map((c) => ({ ...c, message: sanitiseMessage(c.message) }));
          resolve({ data, provider, model: data.model || model, failures });
        } catch (err) {
          clearTimeout(hedge);
          pending--;
          if (settled) return;
          // Aborted because another attempt won the hedge: not a failure,
          // and recording it would pollute the activity feed.
          if (!controller.signal.aborted) {
            failures.push(humanReason(err));
            store.recordActivity({ provider: provider.name, ok: false, reason: humanReason(err), ms: Date.now() - started });
          }
          if (idx < attempts.length) launch();
          else if (!pending) finishErr();
        }
      })();
    };
    if (!attempts.length) finishErr(); else launch();
  });
}

// Streaming: same hedge, raced to the first *meaningful* chunk. Attempts
// buffer their chunks until one produces real content (text or a tool
// call); that attempt wins, its buffered chunks flush to the client, the
// rest of its stream forwards live, and losers abort. This matters
// because a single slow lane (Kilo auto: >30s to first streaming byte,
// 12 Dec 2026) otherwise burns the whole attempt timeout before fallback
// even starts, and an empty/reasoning-only stream must fall back instead
// of handing the client a bare [DONE].
function routeChatStream(body, chain, started, failures, onStreamChunk) {
  const attempts = buildAttempts(chain, failures);
  return new Promise((resolve, reject) => {
    let idx = 0, pending = 0, winner = null, settled = false;
    const controllers = [];
    const finishErr = () => {
      if (settled || winner) return; settled = true;
      reject(poolExhaustedError(failures));
    };
    const launch = () => {
      if (settled || winner || idx >= attempts.length) { if (!pending) finishErr(); return; }
      if (Date.now() - started > BUDGET_MS && failures.length) { if (!pending) finishErr(); return; }
      const attempt = attempts[idx++];
      const controller = new AbortController();
      controllers.push(controller);
      pending++;
      const hedge = setTimeout(launch, HEDGE_MS);
      runStreamAttempt(attempt, controller)
        .catch((err) => {
          if (winner || settled) return;
          if (!controller.signal.aborted) {
            failures.push(humanReason(err));
            store.recordActivity({ provider: attempt.provider.name, ok: false, reason: humanReason(err), ms: Date.now() - started });
          }
        })
        .finally(() => {
          clearTimeout(hedge);
          pending--;
          if (settled || winner) return;
          if (idx < attempts.length) launch();
          else if (!pending) finishErr();
        });
    };

    async function runStreamAttempt({ provider, modelOverride }, controller) {
      const { res, model, clearTimer } = await callProvider(provider, body, { stream: true, signal: controller.signal, modelOverride });
      clearTimer(); // headers arrived; the stall guard below takes over
      if (!res.body) throw emptyReplyError(provider);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let usage = {};
      let servedModel = model;
      let buffered = []; // chunks held until this attempt wins
      let isWinner = false;
      let sentDone = false;
      const emit = (chunk) => {
        try {
          if (chunk === '[DONE]') { if (!sentDone) { sentDone = true; onStreamChunk?.('[DONE]'); } return; }
          onStreamChunk?.(chunk);
        } catch { /* client went away mid-stream; finish quietly */ }
      };
      const handleChunk = (chunk) => {
        if (chunk.usage) usage = chunk.usage;
        if (chunk.model) servedModel = chunk.model;
        if (isWinner) { emit(chunk); return; }
        buffered.push(chunk);
        const choice = chunk.choices?.[0];
        const meaningful = hasUsableContent(choice?.delta) || hasUsableContent(choice?.message);
        if (!meaningful) return;
        if (winner) { controller.abort(); return; } // lost the race mid-buffer
        winner = { provider, model: servedModel };
        isWinner = true;
        for (const c of controllers) if (c !== controller) { try { c.abort(); } catch {} }
        for (const c of buffered) emit(c);
        buffered = [];
      };
      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) return;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') { if (isWinner) emit('[DONE]'); return; }
        let chunk;
        try { chunk = sanitiseChunk(JSON.parse(payload)); } catch { return; }
        if (chunk.error && !chunk.choices) {
          throw new ProviderError(provider, chunk.error.code || 502,
            typeof chunk.error === 'string' ? chunk.error : chunk.error.message || 'stream error');
        }
        handleChunk(chunk);
      };
      try {
        for (;;) {
          let stallTimer;
          const read = await Promise.race([
            reader.read(),
            new Promise((_, rej) => {
              stallTimer = setTimeout(() => {
                const err = new ProviderError(provider, 408, `${provider.name} stalled mid-stream`);
                controller.abort();
                rej(err);
              }, STREAM_STALL_MS);
            }),
          ]).finally(() => clearTimeout(stallTimer));
          if (read.done) break;
          buffer += decoder.decode(read.value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop();
          for (const line of lines) handleLine(line);
          if (winner && !isWinner) return; // another attempt won; stop reading
        }
        buffer += decoder.decode();
        if (buffer.trim()) handleLine(buffer); // final line may lack a newline
      } catch (err) {
        try { await reader.cancel(); } catch {}
        if (isWinner) {
          // Already streaming to the client: close cleanly with [DONE]
          // instead of hanging or erroring mid-answer.
          emit('[DONE]');
        } else {
          throw err;
        }
      }
      if (!isWinner) {
        if (winner) return; // lost the race; not a failure
        throw emptyReplyError(provider); // stream ended with no usable content
      }
      emit('[DONE]'); // guarantee terminator even if upstream omitted it
      store.recordUsage(provider.id, usage.prompt_tokens, usage.completion_tokens);
      store.recordActivity({
        provider: provider.name, model: servedModel, ok: true, ms: Date.now() - started,
        tokens: (usage.prompt_tokens || 0) + (usage.completion_tokens || 0),
        switched: failures.length > 0 || idx > 1,
      });
      settled = true;
      resolve({ provider, model: servedModel, failures });
    }

    if (!attempts.length) finishErr(); else launch();
  });
}

// ---- Free image generation ----------------------------------------------
// Verified Dec 2026: Cloudflare Workers AI is the only recurring daily free
// image quota (~170 FLUX.1 schnell/day from 10,000 neurons, needs the
// user's free Cloudflare key + account ID — same key as chat). OVH serves
// SDXL keyless at 2 req/min/IP; Pollinations serves keyless at
// 1 image/45s/IP. Chain: Cloudflare (if key) -> OVH -> Pollinations.
export const IMAGE_PROVIDERS = [
  { id: 'cloudflare', name: 'Cloudflare Workers AI', needsKey: true,
    limit: '~170 FLUX images/day free (10,000 neurons/day, resets 00:00 UTC)' },
  { id: 'ovh', name: 'OVH AI Endpoints', needsKey: false,
    limit: 'SDXL keyless, 2 images/min per IP, 1024x1024' },
  { id: 'pollinations', name: 'Pollinations', needsKey: false,
    limit: 'Keyless, 1 image every 45 seconds per IP' },
];

async function imageViaCloudflare(prompt) {
  const entry = store.getKey('cloudflare');
  if (!entry?.apiKey || !entry?.accountId) throw new Error('no-key');
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${entry.accountId}/ai/run/@cf/black-forest-labs/flux-1-schnell`,
    { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${entry.apiKey}` },
      body: JSON.stringify({ prompt, steps: 4 }), signal: AbortSignal.timeout(60000) });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.result?.image) throw new Error(`Cloudflare image failed (${res.status})`);
  return { b64: data.result.image, provider: 'Cloudflare Workers AI', model: 'flux-1-schnell' };
}

async function imageViaOvh(prompt) {
  const res = await fetch('https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/images/generations', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'stable-diffusion-xl-base-v10', prompt, n: 1, size: '1024x1024', response_format: 'b64_json' }),
    signal: AbortSignal.timeout(90000) });
  const data = await res.json().catch(() => null);
  const item = data?.data?.[0];
  if (!res.ok || !(item?.b64_json || item?.url)) {
    throw new Error(res.status === 429 ? 'OVH image free limit hit (2/min per IP)' : `OVH image failed (${res.status})`);
  }
  return { b64: item.b64_json || null, url: item.url || null, provider: 'OVH AI Endpoints', model: 'stable-diffusion-xl-base-v10' };
}

async function imageViaPollinations(prompt, size) {
  const [w, h] = /^\d+x\d+$/.test(size || '') ? size.split('x') : ['1024', '1024'];
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=${w}&height=${h}&seed=${Math.floor(Math.random() * 1e9)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(90000) });
  const type = res.headers.get('content-type') || '';
  if (!res.ok || !type.startsWith('image/')) {
    throw new Error(res.status === 402
      ? 'Pollinations free image limit hit (1 image every 45 seconds per IP)'
      : `Pollinations image failed (${res.status})`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return { b64: buf.toString('base64'), provider: 'Pollinations', model: 'pollinations-default' };
}

export async function routeImage(body) {
  const prompt = String(body.prompt || '').trim();
  if (!prompt) { const e = new Error('Describe the image in the "prompt" field.'); e.status = 400; throw e; }
  const failures = [];
  const attempts = [
    () => imageViaCloudflare(prompt),
    () => imageViaOvh(prompt),
    () => imageViaPollinations(prompt, body.size),
  ];
  const started = Date.now();
  for (const attempt of attempts) {
    try {
      const out = await attempt();
      store.recordActivity({ provider: out.provider, model: out.model, ok: true, ms: Date.now() - started, tokens: 0, switched: failures.length > 0 });
      return { ...out, failures };
    } catch (err) {
      if (err.message !== 'no-key') failures.push(err.message);
    }
  }
  const err = new Error(
    `No free image model could draw right now. ${failures.join('; ')}. ` +
    'Wait a minute and try again, or add a free Cloudflare key in Providers for ~170 images a day.');
  err.status = 503; err.failures = failures; throw err;
}

// Live key validation: a real (tiny) test request. Never silently accept.
export async function validateKey(providerId, apiKey, accountId = null) {
  const provider = providerById(providerId);
  if (!provider) return { ok: false, message: 'Unknown provider.' };
  if (provider.kind !== 'chat' && provider.kind !== 'embeddings') {
    return { ok: false, message: `${provider.name} is ${provider.kindLabel?.toLowerCase() || 'not a chat provider'} — LLMPool can't route chat through it, so the key was not saved.` };
  }
  if (provider.needsAccountId && !accountId) {
    return { ok: false, message: `${provider.name} also needs your account ID — paste it in the account ID field.` };
  }
  if (!provider.baseUrl) {
    return { ok: false, message: `${provider.name} has no API endpoint LLMPool can test, so the key was not saved.` };
  }
  const embeddings = provider.kind === 'embeddings';
  const url = `${provider.baseUrl.replace('{accountId}', accountId || '')}/${embeddings ? 'embeddings' : 'chat/completions'}`;
  const attempt = async (model) => {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 30000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(embeddings
          ? { model, input: 'LLMPool key test' }
          : { model, messages: [{ role: 'user', content: 'Reply with: OK' }], max_tokens: 1024 }),
        signal: controller.signal,
      });
      const text = await res.text();
      return { status: res.status, text };
    } finally {
      clearTimeout(t);
    }
  };

  let model = provider.models[0] || null;
  if (!model) {
    try {
      const listRes = await fetch(`${provider.baseUrl.replace('{accountId}', accountId || '')}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(15000),
      });
      if (listRes.ok) {
        const ids = ((await listRes.json()).data || []).map((m) => m.id).filter(Boolean);
        model = ids.find((id) => /flash|70b|small|free|mini/i.test(id)) || ids[0] || null;
      }
    } catch { /* handled below */ }
    if (!model) {
      return { ok: false, message: `${provider.name} didn't list any models for that key. The key was not saved — check it and try again.` };
    }
  }
  let result;
  try {
    result = await attempt(model);
  } catch (err) {
    if (err.name === 'AbortError') {
      return { ok: false, message: `${provider.name} took too long to answer the test request. The key was not saved — try again.` };
    }
    return { ok: false, message: `Could not reach ${provider.name}. Check your connection and try again.` };
  }

  // Model retired/renamed? Discover a live one from the provider's catalog.
  if (result.status === 404 || result.status === 400) {
    try {
      const listRes = await fetch(`${provider.baseUrl.replace('{accountId}', accountId || '')}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(15000),
      });
      if (listRes.ok) {
        const list = await listRes.json();
        const ids = (list.data || []).map((m) => m.id).filter(Boolean);
        const preferred = ids.find((id) => /flash|70b|small|free|mini/i.test(id)) || ids[0];
        if (preferred && preferred !== model) {
          model = preferred;
          result = await attempt(model);
        }
      }
    } catch { /* fall through to status handling */ }
  }

  if (result.status === 200) {
    return { ok: true, model, message: embeddings
      ? `${provider.name} key works — saved. Note: embeddings only, it won't answer chat.`
      : `${provider.name} key works — added to your pool.` };
  }
  if (result.status === 429) {
    return { ok: true, model, message: `${provider.name} key is valid, but its free limit is busy right now. Added anyway — it will join the pool when the limit resets.` };
  }
  if (result.status === 401 || result.status === 403) {
    return { ok: false, message: `That ${provider.name} key didn't work. Check you copied the whole key, then try again.` };
  }
  return {
    ok: false,
    message: `${provider.name} answered with an error (${result.status}). The key was not saved — try again in a minute.`,
  };
}

// Measured/derived zero-key capacity (see README methodology).
export const KEYLESS_TOKENS_PER_DAY = 1270000; // Kilo 1.0M + OVH 0.2M + Pollinations 0.07M

export function poolStatus() {
  const usage = store.usageToday();
  const providers = PROVIDERS.map((p) => {
    const configured = p.keyless || store.hasKey(p.id);
    const u = usage[p.id] || { requests: 0, promptTokens: 0, completionTokens: 0 };
    const usedTokens = u.promptTokens + u.completionTokens;
    return {
      id: p.id, name: p.name, keyless: p.keyless, configured,
      tier: p.tier, quality: p.quality, status: p.status, kind: p.kind,
      kindLabel: p.kindLabel, enabled: store.isEnabled(p.id),
      limit: p.limit, verdict: p.verdict, warning: p.warning,
      cardRequired: p.cardRequired, trainsOnPrompts: p.trainsOnPrompts,
      evalOnly: p.evalOnly,
      keyUrl: p.keyUrl || null, needsAccountId: Boolean(p.needsAccountId),
      models: p.models,
      requestsToday: u.requests, tokensToday: usedTokens,
      dailyTokenBudget: p.dailyTokenBudget,
      // Cooling down only when every model is benched; one model at its
      // limit still leaves the provider usable via its other models.
      coolingDown: p.models.length > 0 && p.models.every((m) => isCooling(p, m)),
    };
  });
  // Honest counter: chat providers in the chain only — embeddings budgets
  // and non-wired catalog entries never inflate the headline number.
  const chainIds = new Set(configuredProviders().map((p) => p.id));
  const active = providers.filter((p) => chainIds.has(p.id));
  const budget = active.reduce((sum, p) => sum + p.dailyTokenBudget, 0);
  const used = active.reduce((sum, p) => sum + p.tokensToday, 0);
  return {
    providers,
    tokensAvailableToday: Math.max(0, budget - used),
    tokensUsedToday: used,
    requestsToday: active.reduce((sum, p) => sum + p.requestsToday, 0),
    keysAdded: providers.filter((p) => !p.keyless && p.configured).length,
    imageProviders: IMAGE_PROVIDERS.map((ip) => ({
      ...ip, configured: ip.needsKey ? store.hasKey(ip.id) : true,
    })),
    keylessTokensPerDay: KEYLESS_TOKENS_PER_DAY,
    activity: store.activity(),
  };
}
