// LLMPool provider catalog — verified 12 Dec 2026 (see PROVIDER-CATALOG.md).
// 38 providers that are actually usable today, tiered honestly:
//   Tier S "Recommended" (12) — suggested first, in priority order
//   Tier A "Good" (15)
//   Tier B "Experimental" (11) — warning label on every card, and they only
//     join the routing chain if the user explicitly enables them.
// 22 dead/revoked free tiers (GitHub Models, Mistral free, …) are NOT here.
// Cerebras is a card-required $5 trial now, labelled as such (Tier B).
// Data lives in catalog.json (generated from the verified research file);
// this module adds wiring facts: chain order, chat capability, overrides
// for endpoints we have live-tested ourselves.
import catalog from './catalog.json' with { type: 'json' };

// Providers that cannot serve chat through a plain OpenAI-compatible call.
// They still appear in the catalog with a clear label, excluded from chain.
const KIND = {
  'voyage-ai': 'embeddings', // embeddings/reranker only — no chat
  'jina-ai': 'embeddings', // embeddings/reranker/reader only — no chat
  'ai-horde': 'async', // crowdsourced async job API, not OpenAI-compatible
  modal: 'self-deploy', // free compute credit; you deploy your own endpoint
  'ibm-watsonx-ai': 'iam', // IAM + project-id auth, not a drop-in key
};

export const KIND_LABEL = {
  embeddings: 'Embeddings only — not chat',
  async: 'Async queue — not chat',
  'self-deploy': 'Self-deploy — not a drop-in API',
  iam: 'Needs IAM/project setup — not drop-in',
};

// Live-tested overrides: endpoints/models verified by our own zero-key
// tests beat researched-but-untested values for the starter pool.
const OVERRIDES = {
  kilo: {
    baseUrl: 'https://api.kilo.ai/api/gateway', // catalog lists ai-gateway.kilo.ai/api/v1; this one answered live
    // beam-contributor is a second live-tested free lane on the same gateway;
    // listing it lets per-model cooldowns fall over to it when the auto lane
    // is slow or rate-limited (observed 12 Dec 2026: auto >30s to first
    // streaming byte while beam answered in ~1.5s).
    models: ['kilo-auto/free', 'reflection/beam-contributor'],
    dailyTokenBudget: 1000000, // conservative cap; catalog arithmetic ceiling is 5M
  },
  ovh: {
    models: [
      'gpt-oss-20b',
      'Meta-Llama-3_3-70B-Instruct',
      'Mistral-Small-3.2-24B-Instruct-2506',
      'gpt-oss-120b',
    ],
    dailyTokenBudget: 200000,
  },
  pollinations: { models: ['openai'], dailyTokenBudget: 70000 }, // 100 replies/day/IP x ~700 tokens
};

// bestModels sometimes carries notes ("… (was $0, time-limited)") or pure
// descriptions. Keep only plausible model IDs; key validation discovers a
// live model from the provider's /models list when ours is stale/absent.
function cleanModels(bestModels) {
  return (bestModels || [])
    .map((m) => m.replace(/\s*\(.*\)\s*$/, '').trim())
    .filter((m) => m && !/\s/.test(m));
}

// Chain order: the user's own Recommended keys first (best quality, their
// quota), then the keyless starter pool (so zero-key still succeeds — with
// no keys added it is the whole chain), then Good keys, keyless Good, and
// Experimental last, only when explicitly enabled.
function chainRank(p) {
  if (p.tier === 'S' && !p.keyless) return 100 + p.priority;
  if (p.tier === 'S' && p.keyless) return 200 + p.priority;
  if (p.tier === 'A' && !p.keyless) return 300 + (p.priority - 100);
  if (p.tier === 'A' && p.keyless) return 400 + (p.priority - 100);
  return 500 + (p.priority - 200); // Tier B
}

export const PROVIDERS = catalog.map((c) => {
  const id = c.mvpId || c.id;
  const kind = KIND[c.id] || 'chat';
  const p = {
    id,
    catalogId: c.id,
    name: c.name,
    tier: c.tier,
    priority: c.priority,
    quality: c.quality,
    status: c.status,
    kind,
    kindLabel: KIND_LABEL[kind] || null,
    keyless: Boolean(c.keyless),
    cardRequired: c.cardRequired, // true | false | 'unknown'
    trainsOnPrompts: c.trainsOnPrompts, // true | false | 'unknown'
    evalOnly: Boolean(c.evalOnly),
    baseUrl: c.baseUrl ? c.baseUrl.replace('{ACCOUNT_ID}', '{accountId}').replace(/\/$/, '') : null,
    keyUrl: c.keyUrl && c.keyUrl.startsWith('https://') ? c.keyUrl : null,
    models: cleanModels(c.bestModels),
    limit: c.freeQuota?.summary || '',
    verdict: c.verdict || '',
    warning: c.warning || '',
    dailyTokenBudget: c.dailyTokenBudgetEstimate || 0,
    needsAccountId: id === 'cloudflare',
    lastVerified: c.lastVerified,
  };
  Object.assign(p, OVERRIDES[id] || {});
  p.chainOrder = chainRank(p);
  return p;
}).sort((a, b) => a.priority - b.priority);

export const providerById = (id) => PROVIDERS.find((p) => p.id === id);
