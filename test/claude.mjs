// One-click Claude Code setup tests — settings merge, backup, detect, launch.
// Run: node test/claude.mjs
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  claudeConnectionStatus, connectClaudeCode, detectClaudeCode,
  mergeClaudeSettings, openClaudeCode, openClaudeCommand,
} from '../src/claude.js';

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};
const BASE = 'http://127.0.0.1:4141';
const KEY = 'llmpool-test-key';

// 1. Merge preserves other settings + env vars
const merged = mergeClaudeSettings(
  { theme: 'dark', env: { FOO: 'bar', ANTHROPIC_API_KEY: 'old' }, permissions: { allow: ['Bash'] } },
  { baseUrl: BASE, apiKey: KEY },
);
check('merge preserves settings', merged.theme === 'dark' && merged.permissions.allow[0] === 'Bash');
check('merge preserves other env, replaces ours',
  merged.env.FOO === 'bar' && merged.env.ANTHROPIC_BASE_URL === BASE && merged.env.ANTHROPIC_API_KEY === KEY);
check('merge tolerates junk input',
  mergeClaudeSettings(null, { baseUrl: BASE, apiKey: KEY }).env.ANTHROPIC_API_KEY === KEY
  && mergeClaudeSettings({ env: 'nope' }, { baseUrl: BASE, apiKey: KEY }).env.ANTHROPIC_BASE_URL === BASE);

// 2. Fresh connect creates ~/.claude/settings.json, no backup needed
const home1 = mkdtempSync(join(tmpdir(), 'llmpool-claude-'));
const r1 = connectClaudeCode({ home: home1, baseUrl: BASE, apiKey: KEY });
const s1 = JSON.parse(readFileSync(r1.settingsPath, 'utf8'));
check('fresh connect writes settings', s1.env.ANTHROPIC_BASE_URL === BASE && s1.env.ANTHROPIC_API_KEY === KEY && r1.backupPath === null);
check('status connected', claudeConnectionStatus({ home: home1, baseUrl: BASE, apiKey: KEY }).connected === true);
check('status not connected with other key',
  claudeConnectionStatus({ home: home1, baseUrl: BASE, apiKey: 'other' }).connected === false);

// 3. Existing settings: backup made, other keys survive
const home2 = mkdtempSync(join(tmpdir(), 'llmpool-claude-'));
mkdirSync(join(home2, '.claude'), { recursive: true });
writeFileSync(join(home2, '.claude', 'settings.json'),
  JSON.stringify({ theme: 'light', env: { KEEP_ME: '1' } }, null, 2));
const r2 = connectClaudeCode({ home: home2, baseUrl: BASE, apiKey: KEY, now: new Date('2026-12-15T01:45:00') });
const s2 = JSON.parse(readFileSync(r2.settingsPath, 'utf8'));
check('existing settings preserved', s2.theme === 'light' && s2.env.KEEP_ME === '1' && s2.env.ANTHROPIC_API_KEY === KEY);
check('backup created with original content',
  Boolean(r2.backupPath) && existsSync(r2.backupPath)
  && JSON.parse(readFileSync(r2.backupPath, 'utf8')).theme === 'light', r2.backupPath || '');

// 4. Corrupt settings: backed up, clean file written, flagged
const home3 = mkdtempSync(join(tmpdir(), 'llmpool-claude-'));
mkdirSync(join(home3, '.claude'), { recursive: true });
writeFileSync(join(home3, '.claude', 'settings.json'), '{not json');
const r3 = connectClaudeCode({ home: home3, baseUrl: BASE, apiKey: KEY });
check('corrupt settings recovered with backup',
  r3.recoveredFromInvalid === true && existsSync(r3.backupPath)
  && JSON.parse(readFileSync(r3.settingsPath, 'utf8')).env.ANTHROPIC_BASE_URL === BASE);

// 5. Detect: fake runner
const found = detectClaudeCode({ home: home1, platform: 'win32',
  run: () => ({ status: 0, stdout: '2.1.346 (Claude Code)\n' }) });
check('detect installed', found.installed && found.version.includes('2.1.346') && found.path.endsWith('claude.exe'));
const missing = detectClaudeCode({ home: home1, platform: 'linux', run: () => ({ status: 1, stdout: '' }) });
check('detect missing', missing.installed === false);

// 6. Launch commands per platform + spawn wiring
const [winCmd, winArgs] = openClaudeCommand({ platform: 'win32', home: 'C:\\Users\\test' });
check('windows opens PowerShell running claude',
  winCmd === 'cmd' && winArgs.join(' ').includes('powershell') && winArgs.join(' ').includes('claude'));
const [macCmd, macArgs] = openClaudeCommand({ platform: 'darwin' });
check('mac opens Terminal running claude', macCmd === 'osascript' && macArgs.join(' ').includes('claude'));
let spawned = null;
openClaudeCode({ platform: 'linux', home: home1, spawnFn: (c, a) => { spawned = [c, a]; return { on() {}, unref() {} }; } });
check('linux launch spawns terminal', spawned[0] === 'gnome-terminal' && spawned[1].join(' ').includes('claude'));

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
