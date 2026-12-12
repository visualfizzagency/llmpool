<p align="center"><img src="assets/logo.svg" width="112" alt="LLMPool logo"></p>

# LLMPool — Free LLM API router. Every free model, one endpoint.

Install it, it already works. Add two free keys in two minutes, and
Claude Code, Cursor, Codex, Cline, Roo Code and Aider run on millions of free
tokens a month — with your own accounts and zero ban risk.

**Honest by design:** answers come from free models (not Claude, not GPT
subscriptions), every response names the model that served it, and the
dashboard shows a truthful estimate of tokens available to *you* today —
not a stacked theoretical headline.

## Quick start

**Desktop app (recommended):** download for Windows, macOS or Linux from
[Releases](https://github.com/visualfizzagency/llmpool/releases/tag/v0.2.2),
run it, and the dashboard opens. Builds are unsigned for now — Windows:
SmartScreen → "More info" → "Run anyway"; macOS: right-click → "Open".

**From source:**

```bash
node src/server.js
# Dashboard:  http://127.0.0.1:4141
# OpenAI API: http://127.0.0.1:4141/v1
```

No account. No login. No Docker. No terminal gymnastics.
Starter models (Kilo Gateway, OVH AI Endpoints, Pollinations) answer with
zero keys. Then tap **Get free key** on any provider card — 38 verified
providers in three honest tiers: 12 **Recommended** (Groq, Gemini, NVIDIA,
Z.ai, OpenRouter, Cloudflare, …), 15 **Good**, and 11 **Experimental**
behind warning labels and an explicit opt-in. Paste the key and LLMPool
tests it live before saving. A wrong key never enters your pool, and dead
free tiers are never listed as addable.

## Connect your tool

The Connect screen gives copy-paste setup **and a step-by-step tutorial**
for Claude Code, Codex, Cursor, Cline, Roo Code, Continue, Windsurf and
Aider — where to paste, how to run, how to verify, and the common mistake
to avoid. Your key is already filled in. Any OpenAI-compatible tool works:
point it at `http://127.0.0.1:4141/v1` with your LLMPool key and model
`llmpool/auto`.

## Free images too

`POST /v1/images/generations` with a `prompt` draws through the free image
lanes, in this order:

- **Cloudflare Workers AI** (your free key): ~170 FLUX.1 schnell images a
  day from the 10,000-neuron daily allowance — the only recurring daily
  free image quota we verified.
- **OVH AI Endpoints** (keyless): SDXL at 2 images/min per IP, 1024×1024.
- **Pollinations** (keyless): 1 image every 45 seconds per IP.

Limits are honest and shown in the dashboard; when a lane is exhausted you
get a plain-English explanation, not a silent failure.

## How the zero-key counter is calculated

Methodology (measured 12 Dec 2026 with repeated live requests): Kilo
Gateway answered 13 of 14 zero-key probes (200 anonymous requests/hour/IP;
we also exclude upstream reasoning, which cut a typical reply from ~55s to
a few seconds). OVH (2 requests/min/IP per model) and Pollinations
(100 replies/day/IP) were already exhausted on our shared test IP — from a
home connection those lanes are yours alone. The counter therefore caps
the zero-key pool at **~1.27M tokens/day** (Kilo 1.0M + OVH 0.2M +
Pollinations 0.07M), well below the arithmetic ceilings, to account for
shared-IP limits and real chat sizes (~600 tokens per measured reply).
It is a conservative estimate of tokens *you* can actually use today, not
a stacked headline. Adding your own free keys grows it by each provider's
published quota.

## How routing works

- Your Recommended key providers first (best quality, your quota), then
  the keyless starter pool — so the very first request succeeds even with
  zero keys. Experimental providers join only if you explicitly enable
  them, after reading their warning.
- On a rate limit, server error or slow provider, LLMPool switches to the
  next provider automatically — fast, with a capped retry budget. No
  90-second hangs; if everything is exhausted you get a human explanation.
- Per-provider usage tracking (requests and tokens today) so you can see
  your pool working.
- Keys are encrypted with AES-256-GCM and never leave your machine.
  The server binds `127.0.0.1` only.

## Provider cards tell the truth

Every provider shows its free limit, whether a card is required, whether
prompts may be used for training, and a plain-English verdict — before you
sign up anywhere. Free limits belong to each provider and can change;
catalog fixes ship to everyone immediately, free.

## Disclosure

Some “Get free key” links may become affiliate links — we may earn a
commission only on new signups, at no extra cost to you; the price you
pay never changes. Affiliate status never changes a provider's tier,
ranking, quota, or warning label.

## LLMPool Pro (via Polar)

**LLMPool Pro — $2.99/month or $19/year.**
The router stays free forever. Pro is for people who want the pool to
stay current and effortless:

- **Live catalog updates** — new free models and quota changes added
  automatically, so your pool never silently goes stale.
- **Smart routing profiles** — fastest, best-quality, or
  longest-context routing, tuned per tool.
- **Usage analytics** — per-provider, per-model history of requests,
  tokens, fallbacks, and savings.
- **Priority support** — faster answers when a provider changes its
  limits or a tool config breaks.

How it works: subscribe through Polar checkout, receive a license key
automatically, paste it into LLMPool's Pro tab to unlock Pro. One key
activates on up to **3 devices**; removing the key in the app frees
that device's slot. LLMPool re-checks the key with Polar daily (7-day
offline grace); if the subscription ends, Pro turns off and you return
to Free automatically. Manage or cancel anytime in the Polar customer
portal. Free features are never removed or paywalled.

## Roadmap

- Desktop app (Windows / macOS / Linux) with signed installers
- One-click connect that writes tool configs automatically (with backup)
- LLMPool Pro (cheap, via Polar): smart routing profiles, usage
  analytics, prompt library packs — the router itself stays free forever

## Licence

MIT. Your accounts, your keys, your pool.
