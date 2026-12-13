export interface ModelPricingSpec {
  /** USD per 1M uncached input tokens */
  inputPerM: number
  /** USD per 1M cache-read input tokens */
  cacheReadPerM: number
  /** USD per 1M cache-write input tokens */
  cacheWritePerM: number
  /** USD per 1M output + reasoning tokens */
  outputPerM: number
}

interface ModelCatalogRule {
  pattern: RegExp
  contextWindow: number
  pricing: ModelPricingSpec
}

const DEFAULT_PRICING_BY_PREFIX: Record<'gemini-pro' | 'gemini-flash' | 'claude-opus' | 'claude-sonnet' | 'claude-haiku' | 'codex-gpt' | 'codex-mini', ModelPricingSpec> = {
  'gemini-pro': { inputPerM: 2.0, cacheReadPerM: 0.2, cacheWritePerM: 2.5, outputPerM: 12.0 },
  'gemini-flash': { inputPerM: 0.3, cacheReadPerM: 0.03, cacheWritePerM: 0.375, outputPerM: 2.5 },
  'claude-opus': { inputPerM: 5.0, cacheReadPerM: 0.5, cacheWritePerM: 6.25, outputPerM: 25.0 },
  'claude-sonnet': { inputPerM: 3.0, cacheReadPerM: 0.3, cacheWritePerM: 3.75, outputPerM: 15.0 },
  'claude-haiku': { inputPerM: 1.0, cacheReadPerM: 0.1, cacheWritePerM: 1.25, outputPerM: 5.0 },
  'codex-gpt': { inputPerM: 1.75, cacheReadPerM: 0.175, cacheWritePerM: 1.75, outputPerM: 14.0 },
  'codex-mini': { inputPerM: 0.4, cacheReadPerM: 0.1, cacheWritePerM: 0.4, outputPerM: 1.6 }
}

const MODEL_CATALOG_RULES: ModelCatalogRule[] = [
  // Antigravity Orchestrator & Gemini 3/4 family (1M context window)
  {
    pattern: /orchestrator|gemini.*(?:pro|neon|argon|hydrogen|carbon|3\.)/i,
    contextWindow: 1_000_000,
    pricing: DEFAULT_PRICING_BY_PREFIX['gemini-pro']
  },
  {
    pattern: /gemini.*flash/i,
    contextWindow: 1_000_000,
    pricing: DEFAULT_PRICING_BY_PREFIX['gemini-flash']
  },
  // Antigravity Claude variants
  {
    pattern: /claude.*opus/i,
    contextWindow: 200_000,
    pricing: DEFAULT_PRICING_BY_PREFIX['claude-opus']
  },
  {
    pattern: /claude.*sonnet/i,
    contextWindow: 200_000,
    pricing: DEFAULT_PRICING_BY_PREFIX['claude-sonnet']
  },
  {
    pattern: /claude.*haiku/i,
    contextWindow: 200_000,
    pricing: DEFAULT_PRICING_BY_PREFIX['claude-haiku']
  },
  // GPT-OSS 120B (Antigravity)
  {
    pattern: /gpt-oss/i,
    contextWindow: 128_000,
    pricing: { inputPerM: 0.15, cacheReadPerM: 0.075, cacheWritePerM: 0.15, outputPerM: 0.6 }
  },
  // Codex / OpenAI models (often reported with explicit model_context_window like 258400 or 272000)
  {
    pattern: /gpt-5(?:\.\d+)?-codex-mini|codex-mini|o4-mini|o3-mini|gpt-4\.1-mini|gpt-5-mini/i,
    contextWindow: 200_000,
    pricing: DEFAULT_PRICING_BY_PREFIX['codex-mini']
  },
  {
    pattern: /codex-auto-review/i,
    contextWindow: 258_400,
    pricing: DEFAULT_PRICING_BY_PREFIX['codex-gpt']
  },
  {
    pattern: /gpt-5(?:\.\d+)?(?:-codex)?|gpt-6|codex/i,
    contextWindow: 272_000,
    pricing: DEFAULT_PRICING_BY_PREFIX['codex-gpt']
  },
  {
    pattern: /^o[134](?:-|$)/i,
    contextWindow: 200_000,
    pricing: DEFAULT_PRICING_BY_PREFIX['codex-gpt']
  }
]

/**
 * Normalizes a raw model identifier for comparison across consecutive turns
 * (e.g. stripping reasoning-effort suffixes when comparing base model identity).
 */
export function normalizeModelIdentity(rawModel: string | null | undefined): string {
  const clean = String(rawModel || '').trim().toLowerCase()
  if (!clean) return ''
  return clean
    .replace(/\s*\([^)]*\)\s*/g, '')
    .replace(/-(?:minimal|low|medium|high|xhigh|max|ultra)$/i, '')
    .trim()
}

/**
 * Produces a concise human-readable model label suitable for narrow sidebar cards.
 */
export function formatShortModelName(rawModel: string | null | undefined): string {
  const clean = String(rawModel || '').trim()
  if (!clean) return 'Unknown'

  if (/^gemini-pro-orchestrator-neon$/i.test(clean)) return 'Orchestrator Neon'
  if (/^gemini-pro-orchestrator-carbon$/i.test(clean)) return 'Orchestrator Carbon'
  if (/^gemini-pro-orchestrator-argon$/i.test(clean)) return 'Orchestrator Argon'
  const orch = clean.match(/^gemini-(?:pro-)?orchestrator-([a-z0-9-]+)$/i)
  if (orch) {
    const tag = orch[1].charAt(0).toUpperCase() + orch[1].slice(1)
    return `Orch ${tag}`
  }

  const gVer = clean.match(/^gemini[\s-]+(\d+(?:\.\d+)?)[\s-]+(pro|flash)/i)
  if (gVer) return `Gemini ${gVer[1]} ${gVer[2].charAt(0).toUpperCase()}${gVer[2].slice(1).toLowerCase()}`

  const g4 = clean.match(/^gemini[\s-]+4[\s-]+([a-z0-9]+)/i)
  if (g4) return `Gemini 4 ${g4[1].charAt(0).toUpperCase()}${g4[1].slice(1).toLowerCase()}`

  if (/^claude-/i.test(clean)) {
    return clean
      .replace(/^claude-/i, 'Claude ')
      .replace(/-\d{8}$/, '')
      .replace(/-/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase())
  }

  return clean.length > 26 ? `${clean.slice(0, 25)}…` : clean
}

export function lookupFallbackContextWindow(
  rawModel: string | null | undefined,
  agent: 'antigravity' | 'codex'
): number | null {
  const clean = String(rawModel || '').trim()
  if (!clean) {
    return agent === 'antigravity' ? 1_000_000 : 258_400
  }
  for (const rule of MODEL_CATALOG_RULES) {
    if (rule.pattern.test(clean)) {
      return rule.contextWindow
    }
  }
  return agent === 'antigravity' ? 1_000_000 : 200_000
}

export function lookupModelPricing(rawModel: string | null | undefined): ModelPricingSpec | null {
  const clean = String(rawModel || '').trim()
  if (!clean) return null
  for (const rule of MODEL_CATALOG_RULES) {
    if (rule.pattern.test(clean)) {
      return rule.pricing
    }
  }
  return null
}

export function estimateTurnCostAndSavings(params: {
  model: string
  uncachedInput: number
  cacheRead: number
  cacheWrite: number
  output: number
  reasoning: number
}): { costUsd: number | null; cacheSavingsUsd: number | null } {
  const spec = lookupModelPricing(params.model)
  if (!spec) {
    return { costUsd: null, cacheSavingsUsd: null }
  }
  const million = 1_000_000
  const generatedOut = Math.max(0, params.output) + Math.max(0, params.reasoning)
  const costUsd =
    (Math.max(0, params.uncachedInput) * spec.inputPerM +
      Math.max(0, params.cacheRead) * spec.cacheReadPerM +
      Math.max(0, params.cacheWrite) * spec.cacheWritePerM +
      generatedOut * spec.outputPerM) /
    million
  const cacheSavingsUsd =
    Math.max(0, params.cacheRead) * Math.max(0, spec.inputPerM - spec.cacheReadPerM) / million
  return { costUsd, cacheSavingsUsd }
}
