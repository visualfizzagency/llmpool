# LLMPool desktop builds (single-file executables)

Built with Node SEA (Single Executable Applications): the official
Node.js binary for each platform, with the LLMPool app bundled and
injected into it. No Electron, no Rust, no installer, no sibling
files — each artifact runs standalone. On launch it prints a banner
and opens the dashboard at http://127.0.0.1:4141 in the default
browser (suppress with `LLMPOOL_NO_OPEN=1`; change port with
`LLMPOOL_PORT`). Keys stay in `~/.llmpool`, AES-256-GCM encrypted,
exactly as in the `node src/server.js` dev run.

## Artifacts (built 12 Dec 2026, Node v24.22.1)

| File | Platform | Size | SHA-256 |
|---|---|---|---|
| `llmpool-linux-x64` | Linux x86-64 (ELF) | 127,208,640 B (~121 MiB) | `35543d88505e972716aeb28b936db11043e0e3e244409db5d9622f9946dae5d8` |
| `llmpool-windows-x64.exe` | Windows x64 (PE32+) | 94,304,768 B (~90 MiB) | `72a6bd9f2e3cac4401e243be51cab6fde0b3d2a3677513e68f9699d200282ce0` |
| `llmpool-macos-arm64` | macOS Apple Silicon (Mach-O arm64) | 122,572,544 B (~117 MiB) | `11d56b48e2d934c3f5f7dea1d84faa2a7c85d4e2fc38c0bf73bbf44203cd40d9` |
| `llmpool-macos-x64` | macOS Intel (Mach-O x86_64) | 125,738,080 B (~120 MiB) | `442bd6de8bd02a015285f038cfafb4e27d1ffe608e1d02ffafc53d34e40d55f0` |

Sizes are mostly the Node runtime itself; that is the SEA trade-off
for a zero-dependency single file. Do NOT `strip` or UPX these
binaries — verified: stripping the Linux build breaks it (postject's
injected section), it no longer starts.

Verification status: the Linux build was executed standalone (copied
alone into an empty directory) — `/`, `/health`, `/assets/logo.svg`,
`/assets/logo-512.png`, `/assets/logo-180.png`, `/favicon.ico`,
`/api/status` and authenticated `/v1/models` all answered correctly,
the served `index.html` was byte-identical to `public/index.html`,
and auto-open invoked `xdg-open http://127.0.0.1:4141`. The Windows
and macOS builds were cross-built on Linux and could not be executed
here; they were verified by file type, embedded-blob contents, and
(for macOS) ad-hoc signature presence. **Test them on real Windows /
Mac hardware before publishing a download page.**

## Rebuild (exact commands)

Requirements: bash, curl, tar, Node + npx (esbuild and postject are
fetched via npx, pinned in the script). The host `node` should be the
same version being embedded (default `v24.22.1`); the script warns
otherwise.

```bash
cd llmpool
scripts/build-sea.sh            # all four targets into dist/
scripts/build-sea.sh linux-x64  # or: win-x64 darwin-arm64 darwin-x64
NODE_VERSION=v24.22.1 scripts/build-sea.sh
```

What the script does, step by step:

1. `npx esbuild@0.28.2 src/server.js --bundle --platform=node
   --format=cjs --target=node24` → one CJS bundle (~96 KB).
   `src/catalog.json` is imported by `providers.js`, so esbuild
   inlines it into the bundle.
2. `node --experimental-sea-config sea-config.json` → SEA blob with
   embedded assets: `public/index.html`, `assets/logo.svg`,
   `assets/logo-512.png`, `assets/logo-180.png`,
   `assets/favicon.ico`, and `src/catalog.json`.
   `useSnapshot`/`useCodeCache` are `false` (both are
   architecture-specific and would break sharing one blob across
   platforms). At runtime `src/server.js` reads these via
   `node:sea` `getAsset()` when `isSea()`, and from disk in dev.
3. Downloads the official Node `v24.22.1` binary per target from
   nodejs.org (`node-v24.22.1-linux-x64.tar.xz`,
   `win-x64/node.exe`, `node-v24.22.1-darwin-arm64.tar.gz`,
   `node-v24.22.1-darwin-x64.tar.gz`) and verifies each against the
   release `SHASUMS256.txt` before use.
4. Injects the blob with `npx postject@1.0.0-alpha.6 <binary>
   NODE_SEA_BLOB sea-prep.blob --sentinel-fuse
   NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2`
   (macOS adds `--macho-segment-name NODE_SEA`).
5. macOS only: ad-hoc re-signs after injection (`codesign --sign -
   --force` on a Mac host; pinned `rcodesign 0.29.0` download on
   Linux x64). Injection invalidates Apple's signature on the
   official binary, and Apple Silicon refuses to run a binary with
   an invalid signature — ad-hoc signing is required, not cosmetic.
6. Deletes all intermediates (`dist/.build-tmp`) unless
   `KEEP_TMP=1`.

## Unsigned-binary warnings (tell users this on the download page)

These builds are **not code-signed with a paid certificate and not
notarized**. That is normal for a free open-source tool, but the OS
will warn on first launch:

- **Windows (SmartScreen):** "Windows protected your PC" → click
  **More info** → **Run anyway**. The injection also invalidates
  Node's original Authenticode signature (`postject` prints
  "The signature seems corrupted!" during the build — expected).
- **macOS (Gatekeeper):** the binary is only ad-hoc signed, so a
  downloaded copy is quarantined: right-click (Control-click) the
  file → **Open** → **Open** again. If macOS still refuses, run
  `xattr -dr com.apple.quarantine ./llmpool-macos-arm64` in Terminal,
  then launch it. (Apple Silicon: use `llmpool-macos-arm64`;
  Intel: `llmpool-macos-x64`. `chmod +x` first if needed.)
- **Linux:** no warning; `chmod +x llmpool-linux-x64` then run it.
  Needs a reasonably current glibc (the official Node binary is
  dynamically linked); it is not a musl/static build.

## Remaining steps before a public release

1. Smoke-test `llmpool-windows-x64.exe` on real Windows and both
   macOS builds on real Macs (auto-open uses `start` on Windows and
   `open` on macOS; only the Linux `xdg-open` path was executed).
2. Optional, paid: Windows Authenticode certificate + macOS
   Developer ID signing/notarization to remove the warnings above.
3. Optional: app icon for the .exe/Mach-O (resource editing /
   `.app` bundle), version metadata, and a checksums file next to
   the downloads (SHA-256 table above).
4. Rebuild on every release — the catalog and UI are frozen into
   the binary at build time.
