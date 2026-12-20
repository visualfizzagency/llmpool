// Local store: unified key, encrypted provider keys, usage counters.
// Everything lives in ~/.llmpool (override with LLMPOOL_HOME).
// No account, no login, nothing leaves this machine.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const HOME = process.env.LLMPOOL_HOME || join(homedir(), '.llmpool');
const CONFIG_PATH = join(HOME, 'config.json');
const MASTER_PATH = join(HOME, 'master.key');

function ensureHome() {
  if (!existsSync(HOME)) mkdirSync(HOME, { recursive: true, mode: 0o700 });
}

function masterKey() {
  ensureHome();
  if (existsSync(MASTER_PATH)) return Buffer.from(readFileSync(MASTER_PATH, 'utf8').trim(), 'hex');
  const key = randomBytes(32);
  writeFileSync(MASTER_PATH, key.toString('hex'), { mode: 0o600 });
  return key;
}

function encrypt(plain) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: enc.toString('base64'),
  };
}

function decrypt(box) {
  const decipher = createDecipheriv('aes-256-gcm', masterKey(), Buffer.from(box.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(box.data, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

const today = () => new Date().toISOString().slice(0, 10);

let config = null;

export function load() {
  if (config) return config;
  ensureHome();
  if (existsSync(CONFIG_PATH)) {
    config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  } else {
    config = {
      unifiedKey: 'llmpool-' + randomBytes(24).toString('hex'),
      keys: {}, // providerId -> { box, accountId, model, addedAt }
      enabled: {}, // providerId -> true (Experimental opt-in)
      usage: { date: today(), providers: {} },
      activity: [],
    };
    save();
  }
  config.enabled ??= {};
  if (config.usage.date !== today()) {
    config.usage = { date: today(), providers: {} };
    save();
  }
  return config;
}

export function save() {
  ensureHome();
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });
  try { chmodSync(CONFIG_PATH, 0o600); } catch {}
}

export const unifiedKey = () => load().unifiedKey;

export function setKey(providerId, apiKey, { accountId = null, model = null } = {}) {
  const c = load();
  c.keys[providerId] = { box: encrypt(apiKey), accountId, model, addedAt: new Date().toISOString() };
  save();
}

export function removeKey(providerId) {
  const c = load();
  delete c.keys[providerId];
  save();
}

export function getKey(providerId) {
  const entry = load().keys[providerId];
  if (!entry) return null;
  try {
    return { apiKey: decrypt(entry.box), accountId: entry.accountId, model: entry.model };
  } catch {
    return null;
  }
}

export const hasKey = (providerId) => Boolean(load().keys[providerId]);

export function recordUsage(providerId, promptTokens = 0, completionTokens = 0) {
  const c = load();
  if (c.usage.date !== today()) c.usage = { date: today(), providers: {} };
  const u = (c.usage.providers[providerId] ??= { requests: 0, promptTokens: 0, completionTokens: 0 });
  u.requests += 1;
  u.promptTokens += promptTokens || 0;
  u.completionTokens += completionTokens || 0;
  save();
}

export function usageToday() {
  const c = load();
  if (c.usage.date !== today()) return {};
  return c.usage.providers;
}

export function recordActivity(event) {
  const c = load();
  c.activity.unshift({ at: new Date().toISOString(), ...event });
  c.activity = c.activity.slice(0, 30);
  save();
}

export const activity = () => load().activity;

// Experimental providers join the chain only on explicit user opt-in.
export function setEnabled(providerId, on) {
  const c = load();
  if (on) c.enabled[providerId] = true; else delete c.enabled[providerId];
  save();
}
export const isEnabled = (providerId) => Boolean(load().enabled?.[providerId]);

// Stable per-installation id. The license activation is bound to it
// (via a hashed fingerprint sent to Polar), so a license cache copied
// to another installation does not validate there.
export function deviceId() {
  const c = load();
  if (!c.deviceId) {
    c.deviceId = randomBytes(16).toString('hex');
    save();
  }
  return c.deviceId;
}

// Pro license, encrypted as one AES-256-GCM payload: key, Polar
// activation id, expiry and last-validation time are all inside the
// authenticated box, so editing config.json (e.g. pushing validatedAt
// or expiresAt into the future) fails decryption and Pro turns off.
export function setLicense({ key, activationId = null, expiresAt = null, benefitId = null, displayKey = null }) {
  const c = load();
  c.license = {
    box: encrypt(JSON.stringify({
      v: 2, key, activationId, expiresAt, benefitId, displayKey,
      deviceId: deviceId(), validatedAt: new Date().toISOString(),
    })),
  };
  save();
}
export function getLicense() {
  const entry = load().license;
  if (!entry) return null;
  try {
    const plain = decrypt(entry.box);
    let payload;
    try { payload = JSON.parse(plain); } catch { payload = null; }
    if (payload?.v === 2) {
      if (payload.deviceId !== deviceId()) return null; // copied cache
      return payload;
    }
    // Legacy format (pre-activation): plain key in the box, metadata
    // alongside. refreshLicense() upgrades it on the next check.
    return {
      key: plain, activationId: null,
      expiresAt: entry.expiresAt, benefitId: entry.benefitId,
      validatedAt: entry.validatedAt, displayKey: null,
    };
  } catch { return null; }
}
export function removeLicense() {
  const c = load();
  delete c.license;
  save();
}
// One-line explanation shown in the Pro tab after an automatic
// downgrade to Free (subscription ended, device limit, ...).
export function setLicenseNotice(message) {
  const c = load();
  if (message) c.licenseNotice = message; else delete c.licenseNotice;
  save();
}
export const licenseNotice = () => load().licenseNotice || null;

// Product Hunt review banner: once dismissed (or clicked), never nag again.
export const reviewBannerDismissed = () => !!load().reviewBannerDismissed;
export function dismissReviewBanner() {
  const c = load();
  c.reviewBannerDismissed = true;
  save();
}

// Remote notifications: each id shows once; dismiss persists forever.
export const dismissedNotifications = () => load().dismissedNotifications || [];
export function dismissNotification(id) {
  const c = load();
  c.dismissedNotifications = [...new Set([...(c.dismissedNotifications || []), String(id).slice(0, 80)])].slice(-100);
  save();
}
