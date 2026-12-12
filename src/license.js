// Pro license activation via Polar's public customer-portal endpoints.
// No access token needed — safe for a desktop app (Polar docs:
// "doesn't require authentication and can be safely used on a public
// client"). The organization_id + benefit_id scope keys to the
// LLMPool Pro benefit in the VisualFizz org, so a key from another
// Polar org or product cannot unlock Pro.
//
// Device limit: the benefit allows 3 activations. We MUST call the
// /activate endpoint once per installation — validate alone does not
// consume a slot, so without activate a key could be shared on
// unlimited machines. Each activation carries a conditions.device_id
// fingerprint; later validations must present the same activation_id
// + fingerprint, so a copied activation does not validate elsewhere.
// "Remove key" calls /deactivate to free the slot for another device.
//
// Expiry / cancellation: Polar revokes the key when a subscription
// ends; the daily re-validation then gets a 404 and Pro turns off
// (back to Free, with a notice in the UI). A known expires_at is also
// enforced locally the moment it passes. Offline, Pro keeps working
// for a 7-day grace period after the last successful check.
//
// Honest limit: this is a local, open-source app. A determined person
// can patch the binary or copy a whole profile folder. The activation
// limit stops casual key sharing/resale (the realistic threat at this
// price); server-side Pro features would be the hard protection later.
import { createHash } from 'node:crypto';
import { platform } from 'node:os';
import * as store from './store.js';

export const POLAR_ORG_ID = '21405144-2902-4426-ab1f-8b07281818a6'; // VisualFizz
export const POLAR_BENEFIT_ID = '2c9cfc57-df67-42c1-90da-f082d21a056e'; // LLMPool Pro license key
export const DEVICE_LIMIT = 3;
const API = process.env.LLMPOOL_POLAR_API
  || 'https://api.polar.sh/v1/customer-portal/license-keys';
const GRACE_MS = 7 * 24 * 3600 * 1000; // offline grace after last good check
const RECHECK_MS = 24 * 3600 * 1000; // re-validate at most daily

const fingerprint = () =>
  createHash('sha256').update(store.deviceId()).digest('hex').slice(0, 32);
const deviceLabel = () =>
  `LLMPool – ${platform()} – ${fingerprint().slice(0, 4)}`;
const maskKey = (key) => `****-${key.slice(-4)}`;

async function polar(path, body) {
  const res = await fetch(`${API}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  let data = null;
  try { data = await res.json(); } catch { /* 204 / empty body */ }
  return { status: res.status, data, detail: data?.detail || '' };
}

const base = (key) => ({
  key, organization_id: POLAR_ORG_ID, benefit_id: POLAR_BENEFIT_ID,
});

// Terminal = Polar says this key/activation is definitively not valid
// (revoked, disabled, expired, limit reached, unknown). Anything else
// (429, 5xx, network) is transient and must not downgrade the user.
function failure({ status, detail }, action) {
  if (status === 404) {
    return {
      ok: false, terminal: true,
      message: action === 'activate'
        ? 'That license key was not found. Check the key from your Polar purchase email and try again.'
        : 'This license key is no longer active (expired, cancelled or revoked). You are back on the Free plan — renewing on Polar reactivates Pro.',
    };
  }
  if (status === 403) {
    const limit = /limit|activation/i.test(detail);
    return {
      ok: false, terminal: true,
      message: limit
        ? `This key is already active on ${DEVICE_LIMIT} devices. Remove it from another machine (or deactivate a device in the Polar customer portal), then try again.`
        : 'This license key is revoked, disabled or expired. You are back on the Free plan — renewing on Polar reactivates Pro.',
    };
  }
  return {
    ok: false, terminal: false,
    message: `Polar could not ${action} the key right now (HTTP ${status}). Try again in a minute.`,
  };
}

export async function validateLicense(key, activationId = null) {
  const body = base(key);
  if (activationId) {
    body.activation_id = activationId;
    body.conditions = { device_id: fingerprint() };
  }
  const r = await polar('validate', body);
  if (r.status !== 200) return failure(r, 'validate');
  if (r.data.status !== 'granted') {
    return {
      ok: false, terminal: true,
      message: `This key is ${r.data.status || 'not active'}. You are back on the Free plan — renewing on Polar reactivates Pro.`,
    };
  }
  return {
    ok: true,
    expiresAt: r.data.expires_at || null,
    benefitId: r.data.benefit_id || POLAR_BENEFIT_ID,
    displayKey: r.data.display_key || maskKey(key),
  };
}

async function claimDeviceSlot(key) {
  const r = await polar('activate', {
    ...base(key),
    label: deviceLabel(),
    conditions: { device_id: fingerprint() },
  });
  if (r.status !== 200 || !r.data?.id) return failure(r, 'activate');
  const lic = r.data.license_key || {};
  return {
    ok: true,
    activationId: r.data.id,
    expiresAt: lic.expires_at || null,
    benefitId: lic.benefit_id || POLAR_BENEFIT_ID,
    displayKey: lic.display_key || maskKey(key),
  };
}

function save(key, result) {
  store.setLicense({
    key,
    activationId: result.activationId,
    expiresAt: result.expiresAt,
    benefitId: result.benefitId,
    displayKey: result.displayKey,
  });
  store.setLicenseNotice(null);
}

export async function activateLicense(key) {
  const clean = (key || '').trim();
  if (!clean) return { ok: false, message: 'Paste your license key first.' };
  const existing = store.getLicense();
  try {
    // Re-activating the same key on this machine must not eat a slot.
    if (existing?.key === clean && existing.activationId) {
      const v = await validateLicense(clean, existing.activationId);
      if (v.ok) {
        save(clean, { ...v, activationId: existing.activationId });
        return { ok: true, message: 'Pro is already active on this machine.', expiresAt: v.expiresAt };
      }
      if (!v.terminal) return v;
      // Activation was removed elsewhere: fall through and claim a slot.
    }
    const result = await claimDeviceSlot(clean);
    if (!result.ok) return result;
    save(clean, result);
    return {
      ok: true,
      message: `Pro activated on this device (key ${result.displayKey}, up to ${DEVICE_LIMIT} devices). Thank you for supporting LLMPool!`,
      expiresAt: result.expiresAt,
    };
  } catch {
    return { ok: false, message: 'Could not reach Polar to activate. Check your internet connection and try again.' };
  }
}

// Remove key = deactivate this device on Polar (frees the slot), then
// wipe the local copy. If Polar is unreachable we still wipe locally —
// the user asked to remove it — and say the slot may need the portal.
export async function deactivateLicense() {
  const lic = store.getLicense();
  if (!lic) return { ok: true, message: 'No license key on this machine.' };
  let freed = !lic.activationId;
  if (lic.activationId) {
    try {
      const r = await polar('deactivate', {
        key: lic.key, organization_id: POLAR_ORG_ID, activation_id: lic.activationId,
      });
      freed = r.status === 204 || r.status === 404;
    } catch { freed = false; }
  }
  store.removeLicense();
  store.setLicenseNotice(null);
  return {
    ok: true,
    message: freed
      ? 'License key removed and this device slot freed. You are on the Free plan.'
      : 'License key removed from this machine. Polar could not be reached, so the device slot may still be used — deactivate it in the Polar customer portal if you hit the device limit.',
  };
}

export function licenseStatus() {
  const lic = store.getLicense();
  const notice = store.licenseNotice();
  if (!lic) return { pro: false, hasLicense: false, notice };
  const expired = lic.expiresAt && new Date(lic.expiresAt) <= new Date();
  const fresh = Date.now() - new Date(lic.validatedAt).getTime() < GRACE_MS;
  const pro = !expired && fresh;
  return {
    pro,
    hasLicense: true,
    displayKey: lic.displayKey || maskKey(lic.key),
    deviceLimit: DEVICE_LIMIT,
    expiresAt: lic.expiresAt,
    validatedAt: lic.validatedAt,
    reason: pro ? 'active' : expired ? 'expired' : 'recheck-needed',
    notice,
  };
}

// Daily re-validation (startup + hourly timer in server.js). Terminal
// failure (cancelled/revoked/expired) downgrades to Free immediately;
// transient failure keeps the offline grace period.
export async function refreshLicense({ force = false } = {}) {
  const lic = store.getLicense();
  if (!lic) return;
  if (!force && Date.now() - new Date(lic.validatedAt).getTime() < RECHECK_MS) return;
  try {
    // Licenses saved before device activations existed have no slot
    // claimed; claim one now so the limit applies to them too.
    if (!lic.activationId) {
      const claimed = await claimDeviceSlot(lic.key);
      if (claimed.ok) { save(lic.key, claimed); return; }
      if (claimed.terminal) {
        store.removeLicense();
        store.setLicenseNotice(claimed.message);
      }
      return;
    }
    const result = await validateLicense(lic.key, lic.activationId);
    if (result.ok) {
      save(lic.key, { ...result, activationId: lic.activationId });
    } else if (result.terminal) {
      store.removeLicense();
      store.setLicenseNotice(result.message);
    }
  } catch { /* offline: keep grace period */ }
}
