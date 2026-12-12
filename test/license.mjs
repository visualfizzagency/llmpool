// License logic tests against a mock Polar API (no network, no real key).
// Covers: device-slot activation, no double-slot on re-activate,
// 3-device limit, deactivate frees a slot, revoked/expired downgrade
// to Free, transient failure keeps Pro, tampered cache turns Pro off.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'LLMPOOL-TEST-KEY-1234';
let mode = 'granted'; // granted | revoked | expired | down
const activations = new Map(); // id -> {conditions}
let seq = 0;

const polar = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(data ? JSON.stringify(data) : '');
    };
    if (mode === 'down') return send(500, { detail: 'boom' });
    if (body.key !== KEY || mode === 'revoked') return send(404, { detail: 'Not found' });
    const expires_at = mode === 'expired' ? '2020-01-01T00:00:00Z' : null;
    if (req.url.endsWith('/activate')) {
      if (activations.size >= 3) return send(403, { detail: 'Activation limit reached' });
      const id = `act-${++seq}`;
      activations.set(id, { conditions: body.conditions });
      return send(200, { id, license_key: { status: 'granted', expires_at, benefit_id: body.benefit_id, display_key: '****-1234' } });
    }
    if (req.url.endsWith('/validate')) {
      const act = activations.get(body.activation_id);
      if (!act || act.conditions?.device_id !== body.conditions?.device_id) {
        return send(404, { detail: 'License key does not match required conditions' });
      }
      return send(200, { status: 'granted', expires_at, benefit_id: body.benefit_id, display_key: '****-1234' });
    }
    if (req.url.endsWith('/deactivate')) {
      if (!activations.delete(body.activation_id)) return send(404, { detail: 'Not found' });
      return send(204, null);
    }
    return send(404, { detail: 'unknown' });
  });
});
await new Promise((r) => polar.listen(0, '127.0.0.1', r));
const api = `http://127.0.0.1:${polar.address().port}`;

// Async spawn: execFileSync would block this process's event loop and
// the mock Polar server could never answer the child.
function run(home, code) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      const lic = await import(${JSON.stringify(join(ROOT, 'src/license.js'))});
      ${code}
    `], { env: { ...process.env, LLMPOOL_HOME: home, LLMPOOL_POLAR_API: api } });
    let out = '', err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code2) => code2 === 0
      ? resolve(JSON.parse(out.trim().split('\n').at(-1)))
      : reject(new Error(err || out)));
  });
}
const home = () => mkdtempSync(join(tmpdir(), 'llmpool-lic-'));
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`);
  cond ? pass++ : fail++;
};

// 1. Activate claims one slot; re-activate same key claims none.
const h1 = home();
let r = await run(h1, `console.log(JSON.stringify({a: await lic.activateLicense('${KEY}'), s: lic.licenseStatus()}))`);
check('activate -> Pro', r.a.ok && r.s.pro && r.s.displayKey === '****-1234');
check('one slot used', activations.size === 1);
r = await run(h1, `console.log(JSON.stringify({a: await lic.activateLicense('${KEY}'), s: lic.licenseStatus()}))`);
check('re-activate same machine -> still one slot', r.a.ok && activations.size === 1);

// 2. Tampered cache (edited expiry/validation inside the box) -> Free.
const cfgPath = join(h1, 'config.json');
const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
cfg.license.box.data = Buffer.from('tampered').toString('base64');
writeFileSync(cfgPath, JSON.stringify(cfg));
r = await run(h1, `console.log(JSON.stringify(lic.licenseStatus()))`);
check('tampered cache -> Free', r.pro === false && r.hasLicense === false);

// 3. Device limit: fill remaining slots from other installs, 4th refused.
const h2 = home(), h3 = home(), h4 = home();
await run(h2, `console.log(JSON.stringify(await lic.activateLicense('${KEY}')))`);
await run(h3, `console.log(JSON.stringify(await lic.activateLicense('${KEY}')))`);
check('3 slots used', activations.size === 3);
r = await run(h4, `console.log(JSON.stringify({a: await lic.activateLicense('${KEY}'), s: lic.licenseStatus()}))`);
check('4th device refused with limit message', !r.a.ok && /3 devices/.test(r.a.message) && !r.s.pro, r.a.message);

// 4. Deactivate frees the slot; the refused device can now activate.
r = await run(h2, `console.log(JSON.stringify({d: await lic.deactivateLicense(), s: lic.licenseStatus()}))`);
check('deactivate -> Free + slot freed', r.d.ok && !r.s.pro && activations.size === 2);
r = await run(h4, `console.log(JSON.stringify({a: await lic.activateLicense('${KEY}'), s: lic.licenseStatus()}))`);
check('freed slot reusable', r.a.ok && r.s.pro && activations.size === 3);

// 5. Transient Polar failure on recheck keeps Pro (grace).
mode = 'down';
r = await run(h4, `await lic.refreshLicense({force:true}); console.log(JSON.stringify(lic.licenseStatus()))`);
check('Polar down on recheck -> Pro kept', r.pro === true);

// 6. Revoked (subscription cancelled) -> downgrade to Free + notice.
mode = 'revoked';
r = await run(h4, `await lic.refreshLicense({force:true}); console.log(JSON.stringify(lic.licenseStatus()))`);
check('revoked -> Free with notice', r.pro === false && r.hasLicense === false && /Free plan/.test(r.notice || ''), r.notice);

// 7. Expired key -> Pro off immediately by local expiry.
mode = 'expired';
await run(h3, `console.log(JSON.stringify(await lic.deactivateLicense()))`); // free a slot first
const h5 = home();
r = await run(h5, `console.log(JSON.stringify({a: await lic.activateLicense('${KEY}'), s: lic.licenseStatus()}))`);
check('expired -> not Pro, reason expired', r.s.pro === false && r.s.reason === 'expired');
mode = 'granted';

// 8. Wrong key refused.
r = await run(home(), `console.log(JSON.stringify(await lic.activateLicense('LLMPOOL-WRONG')))`);
check('wrong key refused', !r.ok && /not found/.test(r.message));

polar.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
