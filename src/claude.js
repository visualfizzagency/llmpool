// One-click Claude Code setup.
// Writes the pool endpoint + key into ~/.claude/settings.json `env`
// (Claude Code reads env from there), preserving every other setting.
// The previous file is backed up first, so disconnecting is just
// restoring the backup or deleting the two env lines.
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function claudeSettingsPath(home = homedir()) {
  return join(home, '.claude', 'settings.json');
}

// Pure merge: keep all existing settings and env vars, set only ours.
export function mergeClaudeSettings(existing, { baseUrl, apiKey }) {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  const env = base.env && typeof base.env === 'object' && !Array.isArray(base.env) ? base.env : {};
  return {
    ...base,
    env: { ...env, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_API_KEY: apiKey },
  };
}

function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

export function connectClaudeCode({ home = homedir(), baseUrl, apiKey, now = new Date() } = {}) {
  if (!baseUrl || !apiKey) throw new Error('Missing pool address or key.');
  const path = claudeSettingsPath(home);
  mkdirSync(join(home, '.claude'), { recursive: true });
  let existing = {};
  let backupPath = null;
  let recoveredFromInvalid = false;
  if (existsSync(path)) {
    backupPath = `${path}.bak-${stamp(now)}`;
    let suffix = 1;
    while (existsSync(backupPath)) backupPath = `${path}.bak-${stamp(now)}-${suffix++}`;
    copyFileSync(path, backupPath);
    try {
      existing = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      // Corrupt settings would break Claude Code anyway; the backup
      // keeps the original, and we write a clean file with our env.
      existing = {};
      recoveredFromInvalid = true;
    }
  }
  const merged = mergeClaudeSettings(existing, { baseUrl, apiKey });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n');
  renameSync(tmp, path);
  return { ok: true, settingsPath: path, backupPath, recoveredFromInvalid };
}

export function claudeConnectionStatus({ home = homedir(), baseUrl, apiKey } = {}) {
  const path = claudeSettingsPath(home);
  let connected = false;
  try {
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    connected = settings?.env?.ANTHROPIC_BASE_URL === baseUrl
      && settings?.env?.ANTHROPIC_API_KEY === apiKey;
  } catch { connected = false; }
  return { settingsPath: path, connected };
}

// Where the native installer puts the binary (also covers PATH installs).
export function claudeCandidates({ home = homedir(), platform = process.platform } = {}) {
  const exe = platform === 'win32' ? 'claude.exe' : 'claude';
  return [join(home, '.local', 'bin', exe), exe];
}

export function detectClaudeCode({ home = homedir(), platform = process.platform, run = spawnSync } = {}) {
  for (const candidate of claudeCandidates({ home, platform })) {
    try {
      const out = run(candidate, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      if (out && out.status === 0) {
        return { installed: true, version: String(out.stdout || '').trim() || null, path: candidate };
      }
    } catch { /* try next candidate */ }
  }
  return { installed: false, version: null, path: null };
}

export const CLAUDE_INSTALL = {
  win32: { label: 'PowerShell', command: 'irm https://claude.ai/install.ps1 | iex' },
  darwin: { label: 'Terminal', command: 'curl -fsSL https://claude.ai/install.sh | bash' },
  linux: { label: 'Terminal', command: 'curl -fsSL https://claude.ai/install.sh | bash' },
  docsUrl: 'https://code.claude.com/docs/en/setup',
};

// Command that opens a fresh terminal in the home folder running claude.
export function openClaudeCommand({ platform = process.platform, home = homedir() } = {}) {
  if (platform === 'win32') {
    return ['cmd', ['/c', 'start', 'powershell', '-NoExit', '-Command', 'Set-Location $HOME; claude']];
  }
  if (platform === 'darwin') {
    return ['osascript', ['-e', 'tell application "Terminal" to do script "cd ~ && claude"',
      '-e', 'tell application "Terminal" to activate']];
  }
  return ['gnome-terminal', ['--working-directory', home, '--', 'bash', '-lc', 'claude; exec bash']];
}

export function openClaudeCode({ platform = process.platform, home = homedir(), spawnFn = spawn } = {}) {
  const [cmd, args] = openClaudeCommand({ platform, home });
  const child = spawnFn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: false });
  if (child?.on) child.on('error', () => {});
  if (child?.unref) child.unref();
  return { ok: true, command: cmd };
}
