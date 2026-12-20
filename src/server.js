#!/usr/bin/env node
// LLMPool — Free LLM API router. Every free model, one endpoint.
// Local only: binds 127.0.0.1, no account, no login, keys never leave
// this machine. Answers come from free models, and every response names
// the model that actually served it.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAsset, isSea } from 'node:sea';
import { PROVIDERS } from './providers.js';
import * as store from './store.js';
import { routeChat, routeImage, validateKey, poolStatus, configuredProviders } from './router.js';
import { anthropicToOpenAI, openAIToAnthropic, AnthropicStream } from './anthropic.js';
import { activateLicense, deactivateLicense, licenseStatus, refreshLicense } from './license.js';
import {
  CLAUDE_INSTALL, claudeConnectionStatus, connectClaudeCode,
  detectClaudeCode, openClaudeCode,
} from './claude.js';
import { checkUpdate, startDownload, downloadStatus } from './update.js';
import { openAppWindow } from './appWindow.js';
import { fetchNotifications } from './notifications.js';

const VERSION = '0.2.5';

const PORT = Number(process.env.LLMPOOL_PORT || 4141);
const HOST = '127.0.0.1';
// In the single-file SEA build there is no sibling public/ or assets/
// folder (and import.meta.url is unavailable in the CJS bundle), so the
// UI and logos are read from assets embedded in the binary itself.
// In dev (node src/server.js) the same files are read from disk.
const IN_SEA = (() => { try { return isSea(); } catch { return false; } })();
const ROOT = (() => {
  try { return join(dirname(fileURLToPath(import.meta.url)), '..'); }
  catch { return process.cwd(); }
})();
// relPath is the SEA asset key and the on-disk path, e.g. 'public/index.html'.
function readAppFile(relPath, encoding) {
  if (IN_SEA) {
    const asset = getAsset(relPath, encoding); // string if encoding, else ArrayBuffer
    return encoding ? asset : Buffer.from(asset);
  }
  return readFileSync(join(ROOT, relPath), encoding);
}
const ASSETS = {
  '/assets/logo.svg': ['assets/logo.svg', 'image/svg+xml'],
  '/assets/logo-512.png': ['assets/logo-512.png', 'image/png'],
  '/assets/logo-180.png': ['assets/logo-180.png', 'image/png'],
  '/favicon.ico': ['assets/favicon.ico', 'image/x-icon'],
};

store.load();
refreshLicense().catch(() => {});
// Keep checking while the app stays open: a cancelled subscription
// must turn Pro off without waiting for a restart.
setInterval(() => refreshLicense().catch(() => {}), 3600 * 1000).unref();

function sendJson(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 20_000_000) req.destroy(); });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('Request body was not valid JSON.')); }
    });
    req.on('error', reject);
  });
}

function authorised(req) {
  const key = store.unifiedKey();
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return bearer === key || req.headers['x-api-key'] === key;
}

function authError(res, anthropic = false) {
  const message = 'This key is not your LLMPool key. Open LLMPool and copy the key from the Home screen.';
  if (anthropic) {
    return sendJson(res, 401, { type: 'error', error: { type: 'authentication_error', message } });
  }
  return sendJson(res, 401, { error: { message, type: 'authentication_error' } });
}

async function handleOpenAIChat(req, res) {
  if (!authorised(req)) return authError(res);
  const body = await readBody(req);
  if (body.stream) {
    // Peek: run routing; headers go out with the first chunk so a total
    // failure can still return a clean JSON error.
    let headersSent = false;
    try {
      const result = await routeChat(body, {
        onStreamChunk: (chunk) => {
          if (!headersSent) {
            headersSent = true;
            res.writeHead(200, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive',
            });
          }
          res.write(chunk === '[DONE]' ? 'data: [DONE]\n\n' : `data: ${JSON.stringify(chunk)}\n\n`);
        },
      });
      if (!headersSent) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: [DONE]\n\n');
      }
      res.end();
      void result;
    } catch (err) {
      if (!headersSent) {
        sendJson(res, err.status || 503, { error: { message: err.message, type: 'pool_exhausted' } });
      } else res.end();
    }
    return;
  }
  try {
    const { data, provider } = await routeChat(body);
    sendJson(res, 200, data, { 'X-LLMPool-Routed-Via': provider.id });
  } catch (err) {
    sendJson(res, err.status || 503, { error: { message: err.message, type: 'pool_exhausted' } });
  }
}

async function handleAnthropicMessages(req, res) {
  if (!authorised(req)) return authError(res, true);
  const body = await readBody(req);
  const openaiBody = anthropicToOpenAI(body);
  if (body.stream) {
    let headersSent = false;
    let translator = null;
    try {
      await routeChat(openaiBody, {
        onStreamChunk: (chunk) => {
          if (!headersSent) {
            headersSent = true;
            res.writeHead(200, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive',
            });
            translator = new AnthropicStream((s) => res.write(s), 'llmpool/auto');
          }
          translator.chunk(chunk);
        },
      });
      if (!headersSent) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        translator = new AnthropicStream((s) => res.write(s), 'llmpool/auto');
        translator.finishStream();
      }
      res.end();
    } catch (err) {
      if (!headersSent) {
        sendJson(res, err.status || 503, {
          type: 'error',
          error: { type: 'overloaded_error', message: err.message },
        });
      } else res.end();
    }
    return;
  }
  try {
    const { data, provider, model } = await routeChat(openaiBody);
    sendJson(res, 200, openAIToAnthropic(data, model), { 'X-LLMPool-Routed-Via': provider.id });
  } catch (err) {
    sendJson(res, err.status || 503, {
      type: 'error',
      error: { type: 'overloaded_error', message: err.message },
    });
  }
}

async function handleImages(req, res) {
  if (!authorised(req)) return authError(res);
  const body = await readBody(req);
  try {
    const out = await routeImage(body);
    const item = out.b64 ? { b64_json: out.b64 } : { url: out.url };
    sendJson(res, 200, { created: Math.floor(Date.now() / 1000), data: [item] },
      { 'X-LLMPool-Routed-Via': out.provider });
  } catch (err) {
    sendJson(res, err.status || 503, { error: { message: err.message, type: 'pool_exhausted' } });
  }
}

function handleModels(req, res) {
  if (!authorised(req)) return authError(res);
  const data = [
    { id: 'llmpool/auto', object: 'model', owned_by: 'llmpool', description: 'Best available free model, automatic fallback' },
    ...configuredProviders().flatMap((p) =>
      p.models.map((m) => ({ id: `${p.id}/${m}`, object: 'model', owned_by: p.id })),
    ),
  ];
  sendJson(res, 200, { object: 'list', data });
}

// One-click Claude Code setup writes to ~/.claude/settings.json and can
// launch a terminal, so only accept calls from this machine's own UI
// (a random website in the browser must not trigger it via CSRF).
function localUiOnly(req) {
  const origin = req.headers.origin || req.headers.referer || '';
  if (!origin) return true; // curl / same-origin fetch without Origin
  try {
    const { hostname } = new URL(origin);
    return hostname === '127.0.0.1' || hostname === 'localhost';
  } catch { return false; }
}

let claudeDetectCache = null;
function claudeStatus() {
  if (!claudeDetectCache) claudeDetectCache = detectClaudeCode();
  const baseUrl = `http://${HOST}:${PORT}`;
  return {
    ...claudeDetectCache,
    ...claudeConnectionStatus({ baseUrl, apiKey: store.unifiedKey() }),
    install: CLAUDE_INSTALL[process.platform] || CLAUDE_INSTALL.linux,
    installDocsUrl: CLAUDE_INSTALL.docsUrl,
    platform: process.platform,
  };
}

// ---- Local UI API (same machine only; the UI itself is the control panel)
async function handleApi(req, res, url) {
  if (url.pathname === '/api/claude/status' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, ...claudeStatus() });
  }
  if (url.pathname === '/api/claude/connect' && req.method === 'POST') {
    if (!localUiOnly(req)) return sendJson(res, 403, { ok: false, message: 'Open the LLMPool dashboard on this machine to connect Claude Code.' });
    try {
      const out = connectClaudeCode({ baseUrl: `http://${HOST}:${PORT}`, apiKey: store.unifiedKey() });
      return sendJson(res, 200, {
        ok: true, ...out,
        message: 'Claude Code is connected to your pool. Now press “Open Claude Code”.',
      });
    } catch (err) {
      return sendJson(res, 500, { ok: false, message: `Could not write Claude Code settings: ${err.message}` });
    }
  }
  if (url.pathname === '/api/claude/open' && req.method === 'POST') {
    if (!localUiOnly(req)) return sendJson(res, 403, { ok: false, message: 'Open the LLMPool dashboard on this machine to launch Claude Code.' });
    claudeDetectCache = null; // user may have just installed it
    if (!claudeStatus().installed) {
      return sendJson(res, 422, { ok: false, message: 'Claude Code is not installed yet — install it with the command below, then try again.' });
    }
    try {
      openClaudeCode();
      return sendJson(res, 200, { ok: true, message: 'Opening Claude Code in a new terminal…' });
    } catch (err) {
      return sendJson(res, 500, { ok: false, message: `Could not open a terminal: ${err.message}` });
    }
  }
  if (url.pathname === '/api/update/check' && req.method === 'GET') {
    try { return sendJson(res, 200, await checkUpdate(VERSION)); }
    catch (e) { return sendJson(res, 502, { ok:false, current:VERSION, message:e.message }); }
  }
  if (url.pathname === '/api/update/download' && req.method === 'POST') {
    if (!localUiOnly(req)) return sendJson(res,403,{ok:false,message:'Open LLMPool on this machine to update.'});
    try { return sendJson(res, 200, { ok:true, ...(await startDownload(VERSION)) }); }
    catch (e) { return sendJson(res, 502, { ok:false, message:e.message }); }
  }
  if (url.pathname === '/api/update/status' && req.method === 'GET') return sendJson(res,200,{ok:true,...downloadStatus()});
  if (url.pathname === '/api/review/dismiss' && req.method === 'POST') {
    if (!localUiOnly(req)) return sendJson(res,403,{ok:false,message:'Open LLMPool on this machine.'});
    store.dismissReviewBanner();
    return sendJson(res,200,{ok:true,reviewBannerDismissed:true});
  }
  if (url.pathname === '/api/notifications' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, notifications: await fetchNotifications(store.dismissedNotifications()) });
  }
  if (url.pathname === '/api/notifications/dismiss' && req.method === 'POST') {
    if (!localUiOnly(req)) return sendJson(res,403,{ok:false,message:'Open LLMPool on this machine.'});
    const { id } = await readBody(req);
    if (id) store.dismissNotification(id);
    return sendJson(res,200,{ok:true});
  }
  if (url.pathname === '/api/status' && req.method === 'GET') {
    return sendJson(res, 200, {
      ...poolStatus(),
      unifiedKey: store.unifiedKey(),
      baseUrl: `http://${HOST}:${PORT}/v1`,
      anthropicBaseUrl: `http://${HOST}:${PORT}`,
      license: licenseStatus(), version: VERSION,
      reviewBannerDismissed: store.reviewBannerDismissed(),
    });
  }
  if (url.pathname === '/api/keys' && req.method === 'POST') {
    const { providerId, apiKey, accountId } = await readBody(req);
    if (!apiKey?.trim()) return sendJson(res, 400, { ok: false, message: 'Paste a key first.' });
    const result = await validateKey(providerId, apiKey.trim(), accountId?.trim() || null);
    if (result.ok) {
      store.setKey(providerId, apiKey.trim(), { accountId: accountId?.trim() || null, model: result.model });
    }
    return sendJson(res, result.ok ? 200 : 422, result);
  }
  const keyMatch = url.pathname.match(/^\/api\/keys\/([a-z0-9-]+)$/);
  if (keyMatch && req.method === 'DELETE') {
    store.removeKey(keyMatch[1]);
    return sendJson(res, 200, { ok: true });
  }
  if (url.pathname === '/api/enable' && req.method === 'POST') {
    const { providerId, enabled } = await readBody(req);
    store.setEnabled(providerId, Boolean(enabled));
    return sendJson(res, 200, { ok: true, providerId, enabled: Boolean(enabled) });
  }
  if (url.pathname === '/api/license/activate' && req.method === 'POST') {
    const { key } = await readBody(req);
    const result = await activateLicense(key);
    return sendJson(res, result.ok ? 200 : 422, result);
  }
  if (url.pathname === '/api/license' && req.method === 'DELETE') {
    return sendJson(res, 200, await deactivateLicense());
  }
  if (url.pathname === '/api/analytics' && req.method === 'GET') {
    if (!licenseStatus().pro) {
      return sendJson(res, 402, { ok: false, message: 'Usage analytics is a Pro feature. Activate your license key in the Pro tab.' });
    }
    return sendJson(res, 200, { ok: true, usageToday: store.usageToday(), activity: store.activity() });
  }
  if (url.pathname === '/api/test' && req.method === 'POST') {
    const started = Date.now();
    try {
      const { data, provider, model, failures } = await routeChat({
        model: 'llmpool/auto',
        messages: [{ role: 'user', content: 'Reply with a short friendly hello and say which model you are, in one sentence.' }],
        max_tokens: 1024,
      });
      return sendJson(res, 200, {
        ok: true,
        reply: data.choices?.[0]?.message?.content || '',
        provider: provider.name,
        model,
        ms: Date.now() - started,
        switched: failures,
      });
    } catch (err) {
      return sendJson(res, 503, { ok: false, message: err.message, ms: Date.now() - started });
    }
  }
  return sendJson(res, 404, { error: { message: 'Not found.' } });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  try {
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = readAppFile('public/index.html', 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    if (url.pathname === '/health') return sendJson(res, 200, { ok: true, app: 'llmpool', version: VERSION });
    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') return await handleOpenAIChat(req, res);
    if (url.pathname === '/v1/messages' && req.method === 'POST') return await handleAnthropicMessages(req, res);
    if (url.pathname === '/v1/models' && req.method === 'GET') return handleModels(req, res);
    if (url.pathname === '/v1/images/generations' && req.method === 'POST') return await handleImages(req, res);
    if (ASSETS[url.pathname] && req.method === 'GET') {
      const [file, type] = ASSETS[url.pathname];
      const data = readAppFile(file);
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' });
      return res.end(data);
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return sendJson(res, 404, {
      error: { message: 'Not found. LLMPool serves /v1/chat/completions, /v1/messages, /v1/images/generations and /v1/models.' },
    });
  } catch (err) {
    if (!res.headersSent) sendJson(res, 500, { error: { message: `LLMPool hit an internal error: ${err.message}` } });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  const status = poolStatus();
  console.log('');
  console.log('  LLMPool — Free LLM API router. Every free model, one endpoint.');
  console.log('');
  console.log(`  Dashboard   http://${HOST}:${PORT}`);
  console.log(`  OpenAI API  http://${HOST}:${PORT}/v1`);
  console.log(`  Claude Code http://${HOST}:${PORT}  (ANTHROPIC_BASE_URL)`);
  console.log(`  Your key    ${store.unifiedKey()}`);
  console.log(`  Pool today  ~${status.tokensAvailableToday.toLocaleString()} free tokens available (estimate)`);
  console.log('');
  console.log('  No account. No login. Keys never leave this machine.');
  console.log('  Answers come from free models — every response names the model that served it.');
  console.log('  Press Ctrl+C to stop.');
  console.log('');
  // Desktop (single-file) builds open the dashboard for you. Dev runs
  // (node src/server.js) don't, unless LLMPOOL_OPEN=1. Suppress either
  // way with LLMPOOL_NO_OPEN=1.
  const shouldOpen = process.env.LLMPOOL_NO_OPEN !== '1'
    && (IN_SEA || process.env.LLMPOOL_OPEN === '1');
  if (shouldOpen) openAppWindow(`http://${HOST}:${PORT}`);
});
