import type { AgentKind } from './protocol'

export interface ContextLimitResult {
  maxTokens: number
  estimated: boolean
}

/**
 * Resolves the effective context window size for Claude Code, Codex, and Antigravity models.
 * Prefers explicit transcript-reported values (such as Codex's `model_context_window`) and
 * automatically upgrades when observed prompt size exceeds the nominal window.
 */
export function resolveContextWindow(
  agent: AgentKind,
  model: string | null | undefined,
  explicitWindow: number | null | undefined,
  observedContextTokens = 0
): ContextLimitResult {
  if (typeof explicitWindow === 'number' && Number.isFinite(explicitWindow) && explicitWindow >= 32_000) {
    return {
      maxTokens: Math.max(explicitWindow, observedContextTokens),
      estimated: false
    }
  }

  const normalized = (model || '').trim().toLowerCase()
  let base = 200_000

  if (agent === 'antigravity') {
    if (normalized.includes('claude')) {
      base = inferClaudeWindow(normalized)
    } else if (normalized.includes('gemini-2.0-flash') || normalized.includes('gemini-2.5') || normalized.includes('gemini-3') || normalized.includes('gemini-4') || normalized.includes('neon')) {
      base = 1_000_000
    } else {
      base = 1_000_000
    }
  } else if (agent === 'claude') {
    base = inferClaudeWindow(normalized)
  } else if (agent === 'codex') {
    if (normalized.includes('gpt-6') || normalized.includes('astra') || normalized.includes('sol')) {
      base = 828_400
    } else if (normalized.includes('gpt-5.4') || normalized.includes('gpt-5.3') || normalized.includes('gpt-5.2')) {
      base = 400_000
    } else if (normalized.includes('gpt-5') || normalized.includes('codex')) {
      base = 272_000
    } else {
      base = 258_400
    }
  }

  // If real usage already surpasses a 200K fallback (e.g. 1M beta or long-context tier), promote to 1M.
  if (observedContextTokens > base) {
    const promoted = observedContextTokens <= 1_000_000 ? 1_000_000 : Math.ceil(observedContextTokens / 100_000) * 100_000
    return { maxTokens: promoted, estimated: true }
  }

  return { maxTokens: base, estimated: true }
}

function inferClaudeWindow(normalizedModel: string): number {
  if (!normalizedModel) return 200_000
  if (normalizedModel.includes('[1m]') || normalizedModel.includes('1m')) return 1_000_000
  // Claude 4.6+, 4.7+, and 5.x Opus/Sonnet run on 1M context windows in current Claude Code
  if (/(?:opus|sonnet)-(?:4-[6-9]|5-[0-9]|[6-9]-)/.test(normalizedModel)) return 1_000_000
  if (/(?:opus|sonnet)-(?:4\.[6-9]|5\.[0-9])/.test(normalizedModel)) return 1_000_000
  return 200_000
}
