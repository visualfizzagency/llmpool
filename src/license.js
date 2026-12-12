// Pro license activation via Polar's public customer-portal endpoints.
// No access token needed — safe for a desktop app (Polar docs:
// "doesn't require authentication and can be safely used on a public
// client"). The organization_id scopes keys to VisualFizz so a key
// from another Polar org cannot unlock Pro.
// Flow for the customer: buy LLMPool Pro on Polar -> Polar emails a
// license key (License Keys benefit) -> paste it in the Pro tab ->
// we validate here and cache the activation encrypted on this machine.
import * as store from './store.js';

export const POLAR_ORG_ID = '21405144-2902-4426-ab1f-8b07281818a6'; // VisualFizz
const VALIDATE_URL = 'https://api.polar.sh/v1/customer-portal/license-keys/validate';
const GRACE_MS = 7 * 24 * 3600 * 1000; // offline grace after last good check

export async function validateLicense(key) {
  const res = await fetch(VALIDATE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, organization_id: POLAR_ORG_ID }),
    signal: AbortSignal.timeout(15000),
  });
  if (res.status === 404) return { ok: false, message: 'That license key was not found. Check the key from your Polar purchase email and try again.' };
  if (!res.ok) return { ok: false, message: `Polar could not validate the key right now (HTTP ${res.status}). Try again in a minute.` };
  const data = await res.json();
  if (data.status !== 'granted') {
    return { ok: false, message: `This key is ${data.status || 'not active'}. If your subscription lapsed, renewing on Polar reactivates it.` };
  }
  return {
    ok: true,
    expiresAt: data.expires_at || null,
    benefitId: data.benefit_id || null,
  };
}

export async function activateLicense(key) {
  const clean = (key || '').trim();
  if (!clean) return { ok: false, message: 'Paste your license key first.' };
  let result;
  try {
    result = await validateLicense(clean);
  } catch {
    return { ok: false, message: 'Could not reach Polar to validate. Check your internet connection and try again.' };
  }
  if (!result.ok) return result;
  store.setLicense(clean, { expiresAt: result.expiresAt, benefitId: result.benefitId });
  return { ok: true, message: 'Pro activated. Thank you for supporting LLMPool!', expiresAt: result.expiresAt };
}

export function licenseStatus() {
  const lic = store.getLicense();
  if (!lic) return { pro: false };
  const fresh = Date.now() - new Date(lic.validatedAt).getTime() < GRACE_MS;
  const notExpired = !lic.expiresAt || new Date(lic.expiresAt) > new Date();
  return { pro: fresh && notExpired, expiresAt: lic.expiresAt, validatedAt: lic.validatedAt };
}

// Re-validate in the background when the cached check is over a day old.
export async function refreshLicense() {
  const lic = store.getLicense();
  if (!lic) return;
  if (Date.now() - new Date(lic.validatedAt).getTime() < 24 * 3600 * 1000) return;
  try {
    const result = await validateLicense(lic.key);
    if (result.ok) store.setLicense(lic.key, { expiresAt: result.expiresAt, benefitId: result.benefitId });
    else if (/not found|not active|lapsed|revoked|disabled/i.test(result.message)) store.removeLicense();
  } catch { /* offline: keep grace period */ }
}
