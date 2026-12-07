import { execFile } from 'node:child_process'
import fs from 'node:fs'
import type { WaitingConfirmationItem } from './protocol'

const MAC_ORCA_BIN = '/Applications/Orca.app/Contents/Resources/bin/orca'
const DEFAULT_BOT_TTL_MS = 10_000

function resolveOrcaBin(): string {
  const override = process.env.ORCA_CLI_COMMAND?.trim() || process.env.ORCA_BIN?.trim()
  if (override) return override
  if (process.platform === 'darwin' && fs.existsSync(MAC_ORCA_BIN)) return MAC_ORCA_BIN
  return 'orca'
}

function execOrcaJson(args: readonly string[], timeoutMs = 8_000): Promise<unknown> {
  const bin = resolveOrcaBin()
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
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

function truncateLine(raw: string, maxLen = 54): string {
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
}

export interface BotSummary {
  id: string
  name: string
}

export function parseBotList(payload: unknown): BotSummary[] {
  const root = payload as { ok?: boolean; result?: { bots?: unknown[] } } | null
  if (!root?.ok || !Array.isArray(root.result?.bots)) return []
  const out: BotSummary[] = []
  for (const raw of root.result.bots) {
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    const name = typeof rec.name === 'string' ? rec.name.trim() : ''
    if (id && name) out.push({ id, name })
  }
  return out
}

export function parseBotNeedsYouItems(
  bot: BotSummary,
  payload: unknown,
  now = Date.now()
): WaitingConfirmationItem[] {
  const root = payload as { ok?: boolean; result?: { items?: unknown[] } } | null
  if (!root?.ok || !Array.isArray(root.result?.items)) return []

  const items: WaitingConfirmationItem[] = []
  for (const raw of root.result.items) {
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as Record<string, unknown>
    if (String(rec.status || '').toLowerCase() !== 'needs_you') continue

    const snoozedUntil = typeof rec.snoozedUntil === 'number' && Number.isFinite(rec.snoozedUntil) ? rec.snoozedUntil : null
    if (snoozedUntil !== null && snoozedUntil > now) continue

    const uid = typeof rec.uid === 'string' && rec.uid.trim() ? rec.uid.trim() : String(rec.number ?? items.length)
    const num = typeof rec.number === 'number' && Number.isFinite(rec.number) ? `#${rec.number} ` : ''
    const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : '待确认事项'

    const q = rec.question && typeof rec.question === 'object' ? (rec.question as Record<string, unknown>) : null
    const decisions = Array.isArray(q?.decisions) ? q.decisions : []
    const firstDecisionQ =
      decisions[0] && typeof decisions[0] === 'object'
        ? String((decisions[0] as { question?: unknown }).question || '').trim()
        : ''
    const gist = typeof q?.gist === 'string' ? q.gist.trim() : ''
    const qText = typeof q?.text === 'string' ? q.text.trim() : ''
    const rawReason = firstDecisionQ || gist || qText || 'Bot 有问题正在等你回复'

    const chat = rec.chat && typeof rec.chat === 'object' ? (rec.chat as Record<string, unknown>) : null
    const botChatId = typeof chat?.id === 'string' && chat.id.trim() ? chat.id.trim() : null

    const updatedAt =
      (typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : null) ??
      (typeof rec.lastActivityAt === 'number' && Number.isFinite(rec.lastActivityAt) ? rec.lastActivityAt : null) ??
      now

    items.push({
      id: `bot-${bot.id}-${uid}`,
      kind: 'bot',
      agent: null,
      title: `${num}${title}`,
      workspaceName: bot.name,
      workspaceId: null,
      terminalId: null,
      sessionKey: null,
      botId: bot.id,
      botChatId,
      reason: truncateLine(rawReason, 56),
      updatedAt
    })
  }

  return items
}

export async function focusBotChat(botId: string, chatId: string | null): Promise<boolean> {
  if (!botId || !chatId) return false
  try {
    const res = (await execOrcaJson(['bot', 'chats', 'open', chatId, '--bot', botId, '--focus', '--json'], 6_000)) as {
      ok?: boolean
    } | null
    return Boolean(res?.ok)
  } catch {
    return false
  }
}

export class BotNeedsYouReader {
  private cached: WaitingConfirmationItem[] = []
  private fetchedAt = 0
  private inflight: Promise<WaitingConfirmationItem[]> | null = null
  private readonly runCli: (args: readonly string[]) => Promise<unknown>

  constructor(runCli: (args: readonly string[]) => Promise<unknown> = (args) => execOrcaJson(args)) {
    this.runCli = runCli
  }

  getSnapshot(): WaitingConfirmationItem[] {
    return this.cached
  }

  async refresh(force = false, now = Date.now()): Promise<WaitingConfirmationItem[]> {
    if (!force && this.fetchedAt > 0 && now - this.fetchedAt < DEFAULT_BOT_TTL_MS) {
      return this.cached
    }
    if (this.inflight) return this.inflight

    this.inflight = (async () => {
      try {
        const listPayload = await this.runCli(['bot', 'list', '--json'])
        const bots = parseBotList(listPayload)
        if (bots.length === 0) {
          this.cached = []
          this.fetchedAt = Date.now()
          return this.cached
        }
        const results = await Promise.all(
          bots.map(async (bot) => {
            try {
              const itemPayload = await this.runCli([
                'bot',
                'item',
                'list',
                '--bot',
                bot.id,
                '--status',
                'needs_you',
                '--json'
              ])
              return parseBotNeedsYouItems(bot, itemPayload, Date.now())
            } catch {
              return []
            }
          })
        )
        this.cached = results.flat().sort((a, b) => b.updatedAt - a.updatedAt)
        this.fetchedAt = Date.now()
        return this.cached
      } catch {
        this.fetchedAt = this.fetchedAt || Date.now()
        return this.cached
      } finally {
        this.inflight = null
      }
    })()

    return this.inflight
  }
}
