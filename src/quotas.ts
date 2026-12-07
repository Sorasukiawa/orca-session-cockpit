import { execFile } from 'node:child_process'
import fs from 'node:fs'
import type { AgentKind, ProviderQuotaSnapshot, QuotasBundle, QuotaWindowSnapshot } from './protocol'

const MAC_ORCA_BIN = '/Applications/Orca.app/Contents/Resources/bin/orca'
const DEFAULT_QUOTA_TTL_MS = 3 * 60_000

function resolveOrcaBin(): string {
  const override = process.env.ORCA_CLI_COMMAND?.trim() || process.env.ORCA_BIN?.trim()
  if (override) return override
  if (process.platform === 'darwin' && fs.existsSync(MAC_ORCA_BIN)) return MAC_ORCA_BIN
  return 'orca'
}

function execOrcaAccountList(timeoutMs = 12_000): Promise<unknown> {
  const bin = resolveOrcaBin()
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      ['account', 'list', '--json'],
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          reject(err)
          return
        }
        try {
          resolve(JSON.parse(stdout))
        } catch (parseErr) {
          reject(parseErr)
        }
      }
    )
  })
}

function clampPct(val: unknown): number | null {
  const n = Number(val)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(100, Math.round(n)))
}

function parseWindow(raw: unknown): QuotaWindowSnapshot | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const usedPercent = clampPct(r.usedPercent)
  if (usedPercent === null) return null
  const resetsAt = typeof r.resetsAt === 'number' && Number.isFinite(r.resetsAt) ? r.resetsAt : null
  const resetDescription =
    typeof r.resetDescription === 'string' && r.resetDescription.trim() ? r.resetDescription.trim() : null
  return {
    usedPercent,
    remainingPercent: Math.max(0, 100 - usedPercent),
    resetsAt,
    resetDescription
  }
}

function parseProvider(provider: AgentKind, raw: unknown): ProviderQuotaSnapshot {
  if (!raw || typeof raw !== 'object') {
    return {
      provider,
      status: 'unavailable',
      planType: null,
      session5h: null,
      weekly7d: null,
      updatedAt: 0
    }
  }
  const r = raw as Record<string, unknown>
  const session5h = parseWindow(r.session)
  const weekly7d = parseWindow(r.weekly)
  const rawStatus = String(r.status || '')
  const status: 'ok' | 'unavailable' | 'error' =
    rawStatus === 'ok' || session5h || weekly7d
      ? 'ok'
      : rawStatus === 'error'
        ? 'error'
        : 'unavailable'
  return {
    provider,
    status,
    planType: typeof r.planType === 'string' && r.planType.trim() ? r.planType.trim() : null,
    session5h,
    weekly7d,
    updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : Date.now()
  }
}

export function parseAccountListQuotas(payload: unknown, now = Date.now()): QuotasBundle {
  const root = payload as { ok?: boolean; result?: { rateLimits?: Record<string, unknown> } } | null
  const limits = root?.result?.rateLimits ?? {}
  return {
    claude: parseProvider('claude', limits.claude),
    codex: parseProvider('codex', limits.codex),
    antigravity: parseProvider('antigravity', limits.antigravity),
    fetchedAt: now,
    error: root?.ok === false ? 'Orca 账号接口返回失败' : null
  }
}

export function emptyQuotasBundle(): QuotasBundle {
  return {
    claude: parseProvider('claude', null),
    codex: parseProvider('codex', null),
    antigravity: parseProvider('antigravity', null),
    fetchedAt: 0,
    error: null
  }
}

export class QuotaReader {
  private cached: QuotasBundle = emptyQuotasBundle()
  private inflight: Promise<QuotasBundle> | null = null

  private readonly fetchFn: () => Promise<unknown>

  constructor(fetchFn: () => Promise<unknown> = execOrcaAccountList) {
    this.fetchFn = fetchFn
  }

  getSnapshot(): QuotasBundle {
    return this.cached
  }

  async refresh(force = false, now = Date.now()): Promise<QuotasBundle> {
    if (!force && this.cached.fetchedAt > 0 && now - this.cached.fetchedAt < DEFAULT_QUOTA_TTL_MS) {
      return this.cached
    }
    if (this.inflight) return this.inflight

    this.inflight = this.fetchFn()
      .then((payload) => {
        this.cached = parseAccountListQuotas(payload, Date.now())
        return this.cached
      })
      .catch((err) => {
        this.cached = {
          ...this.cached,
          fetchedAt: this.cached.fetchedAt || Date.now(),
          error: err instanceof Error ? err.message : '额度读取失败'
        }
        return this.cached
      })
      .finally(() => {
        this.inflight = null
      })

    return this.inflight
  }
}
