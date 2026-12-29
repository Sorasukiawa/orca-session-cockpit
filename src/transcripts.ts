import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveContextWindow } from './context-limits'
import type { AgentKind, AiTodoItem, RunState, TokenCountDetail } from './protocol'

const SEVEN_DAYS_MS = 7 * 24 * 3600_000
export const DISCOVERY_TTL_MS = 90_000
export const HOT_DIR_PROBE_MS = 4_000
export const STALE_REVALIDATE_MS = 5 * 60_000

export const DEFAULT_LARGE_FILE_THRESHOLD_BYTES = 2 * 1024 * 1024
export const DEFAULT_HEAD_WINDOW_BYTES = 128 * 1024
export const DEFAULT_TAIL_WINDOW_BYTES = 1 * 1024 * 1024
export const DEFAULT_COLD_TAIL_WINDOW_BYTES = 256 * 1024
export const DEFAULT_MAX_TAIL_FALLBACK_BYTES = 8 * 1024 * 1024
export const DEFAULT_MAX_CODEX_HEAD_PROBE_BYTES = 8 * 1024 * 1024
export const DEFAULT_MAX_LINE_BYTES = 256 * 1024

const STREAM_CHUNK_BYTES = 64 * 1024
const OVERSIZE_HEAD_BYTES = 2048
const OVERSIZE_TAIL_BYTES = 1024
const WALK_CONCURRENCY = 16
const HOT_FILE_STAT_COUNT = 15
const HOT_INGEST_FILE_LIMIT = 10
const RECENT_MISSING_BRAIN_MS = 10 * 60_000
const BACKGROUND_MIDDLE_CHUNK_BUDGET_BYTES = 1 * 1024 * 1024
const BACKGROUND_MIDDLE_MAX_FILE_BYTES = 256 * 1024 * 1024

const MIN_DURATION_SEC = 0.25
const MAX_DURATION_SEC = 600
const MAX_SANE_TPS = 2500
const LIVE_TPS_WINDOW_MS = 12_000
const WORKING_STALE_MS = 90_000

const EMPTY_BUF: Buffer = Buffer.alloc(0)

// Non-transcript directories that can contain tens of thousands of subdirs (e.g. Antigravity steps/scratch)
const IGNORED_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  'steps',
  'scratch',
  '.user_uploaded',
  'browser_sandbox',
  'browser_evidence',
  'screenshots',
  'cache',
  'crashes',
  'skills',
  'tool-results',
  'implicit',
  'messages',
  'tasks'
])

export interface TurnRecord {
  key: string
  endMs: number
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  reasoning: number
  total: number
  durationSec: number | null
  tps: number | null
}

export interface ParsedSession {
  key: string
  agent: AgentKind
  sessionId: string
  filePath: string
  cwd: string | null
  title: string | null
  model: string | null
  reasoningEffort: string | null
  isSubagent: boolean
  isInternalHelper: boolean
  state: RunState
  updatedAt: number
  mtimeMs: number
  sizeBytes: number
  byteOffset: number
  lineCarry: string
  lastStartMs: number | null
  lastCodexCumulativeTotal: number | null
  explicitContextWindow: number | null
  contextUsed: number
  contextCacheRead: number
  contextUncached: number
  agStepCreatedMs: Map<number, number>
  maxAgStepIndex: number
  turns: Map<string, TurnRecord>
  aiTodos: AiTodoItem[]
  claudeTasksById: Map<string, AiTodoItem>
  claudeTaskCounter: number
  waitingReason: string | null
  waitingKind: 'question' | 'plan' | null
}

export interface DiscoveredTranscript {
  agent: AgentKind
  filePath: string
  sessionIdHint: string
  mtimeMs: number
  sizeBytes: number
  isSubagentHint: boolean
}

export interface TranscriptStoreOptions {
  discoveryTtlMs?: number
  hotDirProbeMs?: number
  staleRevalidateMs?: number
  largeFileThresholdBytes?: number
  headWindowBytes?: number
  tailWindowBytes?: number
  coldTailWindowBytes?: number
  maxTailFallbackBytes?: number
  maxCodexHeadProbeBytes?: number
  maxLineBytes?: number
}

export interface TranscriptStoreStats {
  discoveryRuns: number
  dirReaddirCount: number
  dirCacheHits: number
  hotDirProbes: number
  hotDirHits: number
  tailWindowedReads: number
  oversizeLinesSkipped: number
  bytesReadTotal: number
}

export function emptyTokenDetail(): TokenCountDetail {
  return { total: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }
}

export function addTurnToDetail(target: TokenCountDetail, turn: TurnRecord): void {
  target.input += turn.input
  target.cacheRead += turn.cacheRead
  target.cacheWrite += turn.cacheWrite
  target.output += turn.output
  target.reasoning += turn.reasoning
  target.total += turn.total
}

function subtractTokenDetail(after: TokenCountDetail, before: TokenCountDetail): TokenCountDetail {
  const input = Math.max(0, after.input - before.input)
  const cacheRead = Math.max(0, after.cacheRead - before.cacheRead)
  const cacheWrite = Math.max(0, after.cacheWrite - before.cacheWrite)
  const output = Math.max(0, after.output - before.output)
  const reasoning = Math.max(0, after.reasoning - before.reasoning)
  return {
    input,
    cacheRead,
    cacheWrite,
    output,
    reasoning,
    total: input + cacheRead + cacheWrite + output + reasoning
  }
}

export function normalizeFsPath(raw: string | null | undefined): string | null {
  if (!raw || !raw.trim()) return null
  const normalized = path.posix.normalize(raw.trim().replace(/\\/g, '/'))
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1)
  }
  return normalized
}

function parseIsoMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000
  }
  if (typeof raw !== 'string' || !raw.trim()) return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

function getLocalMidnightMs(now: number): number {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function computeTps(startMs: number | null, endMs: number, generatedTokens: number): { durationSec: number | null; tps: number | null } {
  if (startMs === null || generatedTokens <= 0 || endMs <= startMs) {
    return { durationSec: null, tps: null }
  }
  const durationSec = (endMs - startMs) / 1000
  if (durationSec < MIN_DURATION_SEC || durationSec > MAX_DURATION_SEC) {
    return { durationSec: null, tps: null }
  }
  const rawTps = generatedTokens / durationSec
  if (!Number.isFinite(rawTps) || rawTps <= 0 || rawTps > MAX_SANE_TPS) {
    return { durationSec: null, tps: null }
  }
  return { durationSec, tps: rawTps }
}

// Orca 交接（handoff）对话的首条消息以这段英文说明开头，真正的用户消息在 marker 之后。
// Orca 的会话历史标题会截取这段开头（如 "The saved chat history below provides context for the new …"），
// 所以既要能从完整原文里取出真实消息，也要能识别被截断、拿不到 marker 的标题。
const HANDOFF_LEAD_RE = /^the saved chat history\b/i
const HANDOFF_ANYWHERE_RE = /the saved chat history below provides context/i
const HANDOFF_MARKER = 'Use the current user message for instructions.'
// Orca 派工（dispatched worker）的首条消息是一大段英文前言，真正任务在 "=== TASK ===" 之后
const WORKER_PREAMBLE_RE = /^you are working inside orca\b/i
const WORKER_TASK_MARKER = '=== TASK ==='
const GENERIC_SESSION_TITLE_RE = /^(claude( code)?|codex|antigravity|agy|gemini)(\s+(chat|会话|对话))?$/i
// 终端标题前的转圈/状态符号（Braille 点阵、✳ ✻ 等），只用于比对与展示前清掉
const TITLE_GLYPH_PREFIX_RE = /^[\s\u2800-\u28FF\u2722-\u273D\u00B7\u2022\u25CF\u25CB]+/u

/** 从一条用户消息原文中提取可读标题；交接说明、纯系统注入或无正文时返回 null。 */
export function extractUserTitle(raw: string): string | null {
  if (!raw) return null
  let text = raw
  if (HANDOFF_ANYWHERE_RE.test(text.slice(0, 600))) {
    // 交接正文里可能嵌套旧的交接说明，取最后一个 marker 之后才是这次的用户消息
    const idx = text.lastIndexOf(HANDOFF_MARKER)
    if (idx === -1) return null
    text = text.slice(idx + HANDOFF_MARKER.length)
    const closeIdx = text.search(/<\/USER_REQUEST>/i)
    if (closeIdx !== -1) text = text.slice(0, closeIdx)
  } else {
    // Antigravity 把用户原话包在 <USER_REQUEST> 里，其余 <ADDITIONAL_METADATA> 等是系统注入
    const wrapped = text.match(/<USER_REQUEST>([\s\S]*?)(?:<\/USER_REQUEST>|$)/i)
    if (wrapped) text = wrapped[1]
  }
  if (WORKER_PREAMBLE_RE.test(text.trimStart())) {
    // Antigravity 日志会截掉长消息中段，拿不到任务标记时宁可回退，也不显示前言或半截正文
    const idx = text.indexOf(WORKER_TASK_MARKER)
    if (idx === -1) return null
    text = text.slice(idx + WORKER_TASK_MARKER.length)
  } else if (/^\s*─+\s*From:/.test(text)) {
    // Orca 编排邮件（"──── From: … ────\nSubject: …"）用主题行当标题
    const subject = text.match(/^Subject:\s*(.+)$/m)?.[1]?.trim()
    if (!subject) return null
    text = subject
  }
  text = text
    .replace(/<([A-Za-z][\w:-]*)\b[^>]*>[\s\S]*?<\/\1>/g, ' ')
    .replace(/<\/?[A-Za-z][\w:-]*\b[^>]*>/g, ' ')
    .replace(/^(\s*\[Image #\d+\]\s*)+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text || text.startsWith('# AGENTS.md') || HANDOFF_LEAD_RE.test(text) || WORKER_PREAMBLE_RE.test(text)) return null
  // 标题里不需要 Markdown 记号
  text = text.replace(/^#{1,6}\s+/, '').replace(/\*\*|__|`/g, '').trim()
  if (!text) return null
  return text.length > 72 ? `${text.slice(0, 71)}…` : text
}

/** 清洗 Orca 宿主给的标题（agents.list / agent.listSessions / 事件）；不可用时返回空串。 */
export function cleanHostTitle(raw: string | null | undefined): string {
  const s = (raw || '').replace(TITLE_GLYPH_PREFIX_RE, '').trim()
  if (!s) return ''
  if (
    HANDOFF_ANYWHERE_RE.test(s) ||
    HANDOFF_LEAD_RE.test(s) ||
    WORKER_PREAMBLE_RE.test(s) ||
    /<[A-Za-z][\w:-]*\b[^>]*>/.test(s)
  ) {
    return extractUserTitle(s) ?? ''
  }
  return s
}

/** Orca 默认给新对话起的占位名（如 "Antigravity Chat"），信息量低于真实首条消息。 */
export function isGenericSessionTitle(title: string): boolean {
  return GENERIC_SESSION_TITLE_RE.test(title.trim())
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item)
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>
      if (typeof rec.text === 'string') parts.push(rec.text)
      else if (typeof rec.input_text === 'string') parts.push(rec.input_text)
    }
  }
  return parts.join('\n')
}

function normalizeTodoStatus(raw: unknown): 'pending' | 'in_progress' | 'done' {
  const s = String(raw || '').toLowerCase()
  if (s === 'completed' || s === 'done' || s === 'skipped') return 'done'
  if (s === 'in_progress' || s === 'running' || s === 'active') return 'in_progress'
  return 'pending'
}

export function createParsedSession(file: DiscoveredTranscript): ParsedSession {
  return {
    key: `${file.agent}:${file.sessionIdHint}`,
    agent: file.agent,
    sessionId: file.sessionIdHint,
    filePath: file.filePath,
    cwd: null,
    title: null,
    model: null,
    reasoningEffort: null,
    isSubagent: file.isSubagentHint,
    isInternalHelper: false,
    state: 'done',
    updatedAt: file.mtimeMs,
    mtimeMs: file.mtimeMs,
    sizeBytes: file.sizeBytes,
    byteOffset: 0,
    lineCarry: '',
    lastStartMs: null,
    lastCodexCumulativeTotal: null,
    explicitContextWindow: null,
    contextUsed: 0,
    contextCacheRead: 0,
    contextUncached: 0,
    agStepCreatedMs: new Map(),
    maxAgStepIndex: -1,
    turns: new Map(),
    aiTodos: [],
    claudeTasksById: new Map(),
    claudeTaskCounter: 0,
    waitingReason: null,
    waitingKind: null
  }
}

// Fast regex helpers for extracting scalar metadata from skipped/oversize lines without JSON.parse
const RE_TIMESTAMP = /"timestamp"\s*:\s*"([^"]+)"/
const RE_CREATED_AT = /"created_at"\s*:\s*"([^"]+)"/
const RE_STEP_INDEX = /"step_index"\s*:\s*(\d+)/
const RE_CWD = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/
const RE_IS_SIDECHAIN = /"isSidechain"\s*:\s*true\b/
const RE_CLAUDE_TYPE = /"type"\s*:\s*"(user|assistant|api-request|custom-title)"/
const RE_CODEX_TOP_TYPE = /"type"\s*:\s*"(session_meta|turn_context|response_item|event_msg|compacted|token_usage_record|world_state)"/
const RE_CODEX_SUB_TYPE = /"payload"\s*:\s*\{\s*"type"\s*:\s*"([^"]+)"/
const RE_CODEX_ROLE = /"role"\s*:\s*"(user|assistant)"/
const RE_AG_TYPE = /"type"\s*:\s*"(USER_INPUT|PLANNER_RESPONSE|ERROR_MESSAGE|GENERIC|SYSTEM_MESSAGE|CHECKPOINT)"/

function unescapeJsonString(raw: string): string {
  if (!raw.includes('\\')) return raw
  try {
    return JSON.parse(`"${raw}"`) as string
  } catch {
    return raw
  }
}

function shouldParseClaudeLine(line: string, session: ParsedSession): boolean {
  // Fast reject high-volume irrelevant Claude log records (attachments, blobs, snapshots, etc.)
  if (line.includes('"customTitle"')) return true
  if (line.includes('"assistant"') && (line.includes('"usage"') || line.includes('"tool_use"') || line.includes('"stop_reason"') || line.includes('"model"'))) {
    return true
  }
  if (line.includes('"api-request"') && !line.includes('"api-request-blob"') && !line.includes('"api-request-shape"')) {
    return true
  }
  if (line.includes('"type":"user"') || line.includes('"type": "user"')) {
    // Once title and cwd are known, large user tool_result lines do not need full JSON.parse
    if (line.length > 16_384 && session.title && session.cwd) {
      applyOversizeClaudeLine(session, line.slice(0, OVERSIZE_HEAD_BYTES), line.slice(-OVERSIZE_TAIL_BYTES))
      return false
    }
    return true
  }
  return false
}

function applyOversizeClaudeLine(session: ParsedSession, head: string, tail: string): void {
  const probe = `${head}\n${tail}`
  if (RE_IS_SIDECHAIN.test(probe)) session.isSubagent = true
  if (!session.cwd) {
    const cwdMatch = probe.match(RE_CWD)
    if (cwdMatch?.[1]) {
      const cwd = unescapeJsonString(cwdMatch[1]).trim()
      if (cwd) session.cwd = cwd
    }
  }
  const tsMatch = probe.match(RE_TIMESTAMP)
  const tsMs = tsMatch ? parseIsoMs(tsMatch[1]) : null
  if (tsMs && tsMs > session.updatedAt) session.updatedAt = tsMs

  const typeMatch = probe.match(RE_CLAUDE_TYPE)
  if (typeMatch?.[1] === 'user' || typeMatch?.[1] === 'api-request') {
    if (tsMs) session.lastStartMs = tsMs
    session.state = 'working'
    if (typeMatch[1] === 'user') {
      session.waitingReason = null
      session.waitingKind = null
    }
  }
}

export function applyClaudeLines(session: ParsedSession, lines: string[]): void {
  for (const line of lines) {
    if (!line.trim()) continue
    if (!shouldParseClaudeLine(line, session)) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    const tsMs = parseIsoMs(obj.timestamp)
    if (tsMs && tsMs > session.updatedAt) session.updatedAt = tsMs
    if (obj.isSidechain === true) session.isSubagent = true
    if (typeof obj.cwd === 'string' && obj.cwd.trim()) session.cwd = obj.cwd.trim()
    if (typeof obj.customTitle === 'string' && obj.customTitle.trim()) {
      session.title = obj.customTitle.trim()
    }

    const type = obj.type
    if (type === 'api-request') {
      const params = obj.params as { model?: unknown; output_config?: { effort?: unknown }; effort?: unknown } | undefined
      if (typeof params?.model === 'string' && params.model !== '<synthetic>') {
        session.model = params.model
      }
      const effort = params?.output_config?.effort ?? params?.effort
      if (typeof effort === 'string' && effort.trim()) session.reasoningEffort = effort.trim()
      if (tsMs) session.lastStartMs = tsMs
      session.state = 'working'
      continue
    }

    if (type === 'user') {
      if (tsMs) session.lastStartMs = tsMs
      const msg = obj.message as { content?: unknown } | undefined
      const rawText = extractText(msg?.content)
      if (!session.title && rawText) {
        const clean = extractUserTitle(rawText)
        if (clean) session.title = clean
      }
      session.state = 'working'
      session.waitingReason = null
      session.waitingKind = null
      continue
    }

    if (type === 'assistant') {
      const msg = obj.message as {
        id?: unknown
        model?: unknown
        stop_reason?: unknown
        content?: unknown
        usage?: Record<string, unknown>
      } | undefined
      if (!msg || typeof msg !== 'object') continue

      const model = typeof msg.model === 'string' ? msg.model : null
      if (model === '<synthetic>') continue
      if (model) session.model = model

      const blocks = Array.isArray(msg.content) ? msg.content : []
      let hasInteractiveQuestion = false
      let detectedWaitReason: string | null = null
      let detectedWaitKind: 'question' | 'plan' | null = null
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue
        const b = block as { type?: unknown; name?: unknown; input?: Record<string, unknown> }
        if (b.type !== 'tool_use') continue
        const name = String(b.name || '')
        if (name === 'AskUserQuestion') {
          hasInteractiveQuestion = true
          detectedWaitKind = 'question'
          const qs = Array.isArray(b.input?.questions) ? b.input.questions : []
          const firstQ = qs[0] && typeof qs[0] === 'object' ? String((qs[0] as { question?: unknown }).question || '').trim() : ''
          const fallbackQ = typeof b.input?.question === 'string' ? b.input.question.trim() : ''
          const rawQ = firstQ || fallbackQ
          detectedWaitReason = rawQ ? (rawQ.length > 48 ? `${rawQ.slice(0, 47)}…` : rawQ) : '有选择题等你拍板'
        } else if (name === 'ExitPlanMode') {
          hasInteractiveQuestion = true
          detectedWaitKind = 'plan'
          detectedWaitReason = '实施计划已就绪，等你确认'
        } else if (name === 'TodoWrite' && Array.isArray(b.input?.todos)) {
          const parsed: AiTodoItem[] = []
          let idx = 0
          for (const t of b.input.todos) {
            if (!t || typeof t !== 'object') continue
            const rec = t as Record<string, unknown>
            const text = String(rec.content || rec.activeForm || '').trim()
            if (!text) continue
            parsed.push({
              id: String(rec.id || `todo-${idx++}`),
              text,
              status: normalizeTodoStatus(rec.status)
            })
          }
          session.aiTodos = parsed
        } else if (name === 'TaskCreate' && b.input) {
          const text = String(b.input.subject || b.input.description || '').trim()
          if (text) {
            const id = String(++session.claudeTaskCounter)
            session.claudeTasksById.set(id, { id, text, status: 'pending' })
            session.aiTodos = Array.from(session.claudeTasksById.values())
          }
        } else if (name === 'TaskUpdate' && b.input) {
          const id = String(b.input.taskId || '')
          if (id) {
            if (String(b.input.status || '').toLowerCase() === 'deleted') {
              session.claudeTasksById.delete(id)
            } else {
              const prev = session.claudeTasksById.get(id)
              const text = String(b.input.subject || prev?.text || '').trim()
              if (text) {
                session.claudeTasksById.set(id, {
                  id,
                  text,
                  status: b.input.status ? normalizeTodoStatus(b.input.status) : prev?.status ?? 'pending'
                })
              }
            }
            session.aiTodos = Array.from(session.claudeTasksById.values())
          }
        }
      }

      const stopReason = typeof msg.stop_reason === 'string' ? msg.stop_reason : null
      if (stopReason === 'end_turn' || stopReason === 'stop_sequence' || stopReason === 'max_tokens') {
        session.state = 'done'
        session.waitingReason = null
        session.waitingKind = null
      } else {
        session.state = hasInteractiveQuestion ? 'waiting' : 'working'
        session.waitingReason = hasInteractiveQuestion ? detectedWaitReason : null
        session.waitingKind = hasInteractiveQuestion ? detectedWaitKind : null
      }

      const usage = msg.usage
      if (!usage || typeof usage !== 'object') continue

      const input = Math.max(0, Number(usage.input_tokens) || 0)
      const output = Math.max(0, Number(usage.output_tokens) || 0)
      const cacheRead = Math.max(0, Number(usage.cache_read_input_tokens) || 0)
      const cacheWrite = Math.max(0, Number(usage.cache_creation_input_tokens) || 0)
      const total = input + output + cacheRead + cacheWrite
      if (total <= 0) continue

      // Current prompt fill in Claude is uncached input + cache_read + cache_creation
      const promptCtx = input + cacheRead + cacheWrite
      if (promptCtx > 0) {
        session.contextUsed = promptCtx
        session.contextCacheRead = cacheRead
        session.contextUncached = input + cacheWrite
      }

      const endMs = tsMs ?? session.updatedAt
      const turnKey =
        typeof msg.id === 'string' && msg.id
          ? msg.id
          : typeof obj.uuid === 'string' && obj.uuid
            ? obj.uuid
            : `claude-${session.turns.size}-${endMs}`
      const { durationSec, tps } = computeTps(session.lastStartMs, endMs, output)
      session.turns.set(turnKey, {
        key: turnKey,
        endMs,
        input,
        cacheRead,
        cacheWrite,
        output,
        reasoning: 0,
        total,
        durationSec,
        tps
      })
      session.lastStartMs = endMs
    }
  }
}

interface CodexUsageSnapshot {
  tsMs: number | null
  cumulativeTotal: number | null
  cumulativeDetail: TokenCountDetail | null
  lastDetail: TokenCountDetail | null
}

function normalizeCodexUsage(raw: Record<string, unknown> | undefined, includesReasoning: boolean): TokenCountDetail | null {
  if (!raw || typeof raw !== 'object') return null
  const rawInput = Math.max(0, Number(raw.input_tokens) || 0)
  const cacheRead = Math.max(0, Number(raw.cached_input_tokens) || 0)
  const cacheWrite = Math.max(0, Number(raw.cache_write_input_tokens) || 0)
  // OpenAI/Codex `input_tokens` includes `cached_input_tokens`
  const uncachedInput = Math.max(0, rawInput - cacheRead)

  const rawOutput = Math.max(0, Number(raw.output_tokens) || 0)
  const reasoning = Math.max(0, Number(raw.reasoning_output_tokens) || 0)
  const nonReasoningOutput = includesReasoning ? Math.max(0, rawOutput - reasoning) : rawOutput
  const total = uncachedInput + cacheRead + cacheWrite + nonReasoningOutput + reasoning
  return {
    input: uncachedInput,
    cacheRead,
    cacheWrite,
    output: nonReasoningOutput,
    reasoning,
    total
  }
}

function parseCodexTokenCountLine(line: string): CodexUsageSnapshot | null {
  if (!line.includes('"token_count"')) return null
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  if (obj.type !== 'event_msg') return null
  const payload = obj.payload as Record<string, unknown> | undefined
  if (!payload || payload.type !== 'token_count') return null
  const info = payload.info as Record<string, unknown> | null | undefined
  if (!info || typeof info !== 'object') return null

  const includesReasoning = info.last_usage_includes_reasoning !== false
  const totalUsageObj = info.total_token_usage as Record<string, unknown> | undefined
  const lastUsageObj = info.last_token_usage as Record<string, unknown> | undefined
  const cumulativeTotalRaw = Number(totalUsageObj?.total_tokens)
  const cumulativeTotal = Number.isFinite(cumulativeTotalRaw) && cumulativeTotalRaw > 0 ? cumulativeTotalRaw : null
  return {
    tsMs: parseIsoMs(obj.timestamp),
    cumulativeTotal,
    cumulativeDetail: normalizeCodexUsage(totalUsageObj, includesReasoning),
    lastDetail: normalizeCodexUsage(lastUsageObj, includesReasoning)
  }
}

function shouldParseCodexLine(line: string, session: ParsedSession): boolean {
  const head = line.slice(0, 320)
  const topMatch = head.match(RE_CODEX_TOP_TYPE)
  if (!topMatch) return true
  const topType = topMatch[1]
  if (topType === 'compacted' || topType === 'token_usage_record' || topType === 'world_state') {
    const tsMatch = head.match(RE_TIMESTAMP)
    const tsMs = tsMatch ? parseIsoMs(tsMatch[1]) : null
    if (tsMs && tsMs > session.updatedAt) session.updatedAt = tsMs
    return false
  }
  if (topType === 'session_meta' || topType === 'turn_context') return true

  const subMatch = head.match(RE_CODEX_SUB_TYPE)
  const subType = subMatch?.[1] ?? ''
  if (topType === 'event_msg') {
    if (
      subType === 'token_count' ||
      subType === 'task_complete' ||
      subType === 'turn_aborted' ||
      subType === 'task_started' ||
      subType === 'user_message' ||
      subType === 'agent_message'
    ) {
      return true
    }
    if (subType) {
      // Skip giant item_completed, agent_reasoning, thread_settings_applied, etc.
      const tsMatch = head.match(RE_TIMESTAMP)
      const tsMs = tsMatch ? parseIsoMs(tsMatch[1]) : null
      if (tsMs && tsMs > session.updatedAt) session.updatedAt = tsMs
      return false
    }
    return true
  }

  if (topType === 'response_item') {
    if (subType === 'custom_tool_call_output' || subType === 'custom_tool_call' || subType === 'reasoning') {
      const tsMatch = head.match(RE_TIMESTAMP)
      const tsMs = tsMatch ? parseIsoMs(tsMatch[1]) : null
      if (tsMs && tsMs > session.updatedAt) session.updatedAt = tsMs
      return false
    }
    if (subType === 'function_call_output') {
      // Only timestamp + state transition needed; never JSON.parse huge tool output bodies
      const tsMatch = head.match(RE_TIMESTAMP)
      const tsMs = tsMatch ? parseIsoMs(tsMatch[1]) : null
      if (tsMs && tsMs > session.updatedAt) session.updatedAt = tsMs
      if (tsMs) session.lastStartMs = tsMs
      session.state = 'working'
      session.waitingReason = null
      session.waitingKind = null
      return false
    }
    if (subType === 'message' && line.length > 16_384 && session.title) {
      const roleMatch = head.match(RE_CODEX_ROLE)
      if (roleMatch?.[1] === 'user') {
        const tsMatch = head.match(RE_TIMESTAMP)
        const tsMs = tsMatch ? parseIsoMs(tsMatch[1]) : null
        if (tsMs && tsMs > session.updatedAt) session.updatedAt = tsMs
        session.state = 'working'
        return false
      }
    }
    return true
  }

  return true
}

function applyOversizeCodexLine(session: ParsedSession, head: string): void {
  const tsMatch = head.match(RE_TIMESTAMP)
  const tsMs = tsMatch ? parseIsoMs(tsMatch[1]) : null
  if (tsMs && tsMs > session.updatedAt) session.updatedAt = tsMs

  const topMatch = head.match(RE_CODEX_TOP_TYPE)
  if (!topMatch) return
  if (topMatch[1] === 'response_item') {
    const subMatch = head.match(RE_CODEX_SUB_TYPE)
    const subType = subMatch?.[1] ?? ''
    if (subType === 'function_call_output') {
      if (tsMs) session.lastStartMs = tsMs
      session.state = 'working'
      session.waitingReason = null
      session.waitingKind = null
    } else if (subType === 'message') {
      const roleMatch = head.match(RE_CODEX_ROLE)
      if (roleMatch?.[1] === 'user') {
        session.state = 'working'
      }
    }
  }
}

export function applyCodexLines(session: ParsedSession, lines: string[]): void {
  for (const line of lines) {
    if (!line.trim()) continue
    if (!shouldParseCodexLine(line, session)) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    const topType = obj.type
    const payload = (obj.payload && typeof obj.payload === 'object' ? obj.payload : {}) as Record<string, unknown>
    const tsMs = parseIsoMs(obj.timestamp)
    if (tsMs && tsMs > session.updatedAt) session.updatedAt = tsMs

    if (topType === 'session_meta') {
      if (typeof payload.cwd === 'string' && payload.cwd.trim()) session.cwd = payload.cwd.trim()
      const metaId = typeof payload.id === 'string' ? payload.id.trim() : ''
      if (metaId && !session.isSubagent) {
        session.sessionId = metaId
        session.key = `codex:${metaId}`
      }
      const src = payload.source
      const srcKind = typeof src === 'string' ? src : (src && typeof src === 'object' ? String((src as { kind?: unknown }).kind || '') : '')
      if (srcKind === 'subagent' || (src && typeof src === 'object' && 'subagent' in src && Boolean((src as { subagent?: unknown }).subagent))) {
        session.isSubagent = true
      }
      if (srcKind === 'memory_consolidation' || srcKind === 'guardian_review') {
        session.isInternalHelper = true
      }
      continue
    }

    if (topType === 'turn_context') {
      if (typeof payload.cwd === 'string' && payload.cwd.trim()) session.cwd = payload.cwd.trim()
      if (typeof payload.model === 'string' && payload.model.trim()) session.model = payload.model.trim()
      const effort = payload.effort ?? payload.reasoning_effort
      if (typeof effort === 'string' && effort.trim()) session.reasoningEffort = effort.trim()
      if (tsMs) session.lastStartMs = tsMs
      continue
    }

    if (topType === 'response_item') {
      if (payload.type === 'message' && payload.role === 'user') {
        const text = extractText(payload.content)
        if (!session.title && text) {
          const clean = extractUserTitle(text)
          if (clean) session.title = clean
        }
        session.state = 'working'
      } else if (payload.type === 'message' && payload.role === 'assistant') {
        if (payload.phase === 'final_answer') session.state = 'done'
      } else if (payload.type === 'function_call') {
        const fnName = String(payload.name || '')
        if (fnName === 'request_user_input') {
          session.state = 'waiting'
          session.waitingKind = 'question'
          let reason = '有输入/选择项等你确认'
          if (typeof payload.arguments === 'string') {
            try {
              const parsed = JSON.parse(payload.arguments) as { questions?: Array<{ question?: unknown }>; question?: unknown }
              const q = String(parsed.questions?.[0]?.question || parsed.question || '').trim()
              if (q) reason = q.length > 48 ? `${q.slice(0, 47)}…` : q
            } catch {
              // ignore
            }
          }
          session.waitingReason = reason
        } else {
          session.state = 'working'
          session.waitingReason = null
          session.waitingKind = null
        }
        if (fnName === 'update_plan' && typeof payload.arguments === 'string') {
          try {
            const parsed = JSON.parse(payload.arguments) as { plan?: unknown }
            if (Array.isArray(parsed.plan)) {
              session.aiTodos = parsed.plan
                .map((item, idx) => {
                  const rec = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
                  const text = String(rec.step || rec.title || '').trim()
                  if (!text) return null
                  return { id: `plan-${idx}`, text, status: normalizeTodoStatus(rec.status) }
                })
                .filter((x): x is AiTodoItem => Boolean(x))
            }
          } catch {
            // ignore malformed plan JSON
          }
        }
      } else if (payload.type === 'function_call_output') {
        if (tsMs) session.lastStartMs = tsMs
        session.state = 'working'
        session.waitingReason = null
        session.waitingKind = null
      }
      continue
    }

    if (topType === 'event_msg') {
      const evType = payload.type
      if (evType === 'task_complete' || evType === 'turn_aborted') {
        session.state = 'done'
        session.waitingReason = null
        session.waitingKind = null
        continue
      }
      if (evType === 'agent_message' && payload.phase === 'final_answer') {
        session.state = 'done'
        session.waitingReason = null
        session.waitingKind = null
        continue
      }
      if (evType === 'task_started' || evType === 'user_message') {
        if (tsMs) session.lastStartMs = tsMs
        if (evType === 'user_message' && typeof payload.message === 'string' && !session.title) {
          const clean = extractUserTitle(payload.message)
          if (clean) session.title = clean
        }
        session.state = 'working'
        continue
      }
      if (evType === 'token_count') {
        const info = payload.info as Record<string, unknown> | null
        if (!info || typeof info !== 'object') continue

        const cw = Number(info.model_context_window)
        if (Number.isFinite(cw) && cw >= 32_000) {
          session.explicitContextWindow = cw
        }

        const totalUsage = info.total_token_usage as Record<string, unknown> | undefined
        const cumulativeTotal = Number(totalUsage?.total_tokens)
        if (Number.isFinite(cumulativeTotal) && cumulativeTotal > 0) {
          if (session.lastCodexCumulativeTotal === cumulativeTotal) continue
          session.lastCodexCumulativeTotal = cumulativeTotal
        }

        const last = info.last_token_usage as Record<string, unknown> | undefined
        if (!last || typeof last !== 'object') continue

        const rawInput = Math.max(0, Number(last.input_tokens) || 0)
        const cacheRead = Math.max(0, Number(last.cached_input_tokens) || 0)
        const cacheWrite = Math.max(0, Number(last.cache_write_input_tokens) || 0)
        // OpenAI/Codex `input_tokens` includes `cached_input_tokens`
        const uncachedInput = Math.max(0, rawInput - cacheRead)

        const rawOutput = Math.max(0, Number(last.output_tokens) || 0)
        const reasoning = Math.max(0, Number(last.reasoning_output_tokens) || 0)
        const includesReasoning = info.last_usage_includes_reasoning !== false
        const nonReasoningOutput = includesReasoning ? Math.max(0, rawOutput - reasoning) : rawOutput
        const generatedOut = nonReasoningOutput + reasoning

        const promptCtx = rawInput + cacheWrite
        if (promptCtx > 0) {
          session.contextUsed = promptCtx
          session.contextCacheRead = cacheRead
          session.contextUncached = uncachedInput + cacheWrite
        }

        const total = uncachedInput + cacheRead + cacheWrite + generatedOut
        if (total <= 0) continue

        const endMs = tsMs ?? session.updatedAt
        const { durationSec, tps } = computeTps(session.lastStartMs, endMs, generatedOut)
        const turnKey = `codex-${Number.isFinite(cumulativeTotal) ? cumulativeTotal : `${session.turns.size}-${endMs}`}`
        session.turns.set(turnKey, {
          key: turnKey,
          endMs,
          input: uncachedInput,
          cacheRead,
          cacheWrite,
          output: nonReasoningOutput,
          reasoning,
          total,
          durationSec,
          tps
        })
        session.lastStartMs = endMs
      }
    }
  }
}

function recordAgStepTimestamp(session: ParsedSession, stepIndex: number, tsMs: number): void {
  if (tsMs > session.updatedAt) session.updatedAt = tsMs
  session.agStepCreatedMs.set(stepIndex, tsMs)
  for (let prev = stepIndex - 1; prev >= Math.max(0, stepIndex - 4); prev--) {
    const prevTurn = session.turns.get(`ag-${prev}`)
    const prevStart = session.agStepCreatedMs.get(prev) ?? null
    if (prevTurn && prevStart !== null && tsMs > prevStart && prevTurn.tps === null) {
      const { durationSec, tps } = computeTps(prevStart, tsMs, prevTurn.output + prevTurn.reasoning)
      if (durationSec !== null && tps !== null) {
        prevTurn.durationSec = durationSec
        prevTurn.tps = tps
      }
      if (tsMs > prevTurn.endMs) prevTurn.endMs = tsMs
      break
    }
  }
  if (stepIndex >= session.maxAgStepIndex) {
    session.maxAgStepIndex = stepIndex
  }
  session.lastStartMs = tsMs
}

function applyOversizeAntigravityLine(session: ParsedSession, head: string): void {
  const tsMatch = head.match(RE_CREATED_AT)
  const tsMs = tsMatch ? parseIsoMs(tsMatch[1]) : null
  const idxMatch = head.match(RE_STEP_INDEX)
  const stepIndex = idxMatch ? Number(idxMatch[1]) : null
  if (stepIndex !== null && Number.isFinite(stepIndex) && tsMs) {
    recordAgStepTimestamp(session, stepIndex, tsMs)
  } else if (tsMs) {
    if (tsMs > session.updatedAt) session.updatedAt = tsMs
    session.lastStartMs = tsMs
  }
}

function shouldParseAntigravityLine(line: string, session: ParsedSession): boolean {
  const head = line.slice(0, 260)
  const typeMatch = head.match(RE_AG_TYPE)
  if (!typeMatch) return true
  const t = typeMatch[1]
  if (t === 'GENERIC' || t === 'SYSTEM_MESSAGE' || t === 'CHECKPOINT') {
    applyOversizeAntigravityLine(session, head)
    return false
  }
  return true
}

export function applyAntigravityLines(session: ParsedSession, lines: string[], isFinalBatch = true): void {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    if (!shouldParseAntigravityLine(line, session)) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    const tsMs = parseIsoMs(obj.created_at)
    if (tsMs && tsMs > session.updatedAt) session.updatedAt = tsMs

    const hasIdx = typeof obj.step_index === 'number' && Number.isFinite(obj.step_index)
    const stepIndex = hasIdx ? (obj.step_index as number) : session.turns.size
    const stepType = String(obj.type || '')
    const stepStatus = String(obj.status || '')

    if (hasIdx && tsMs) {
      session.agStepCreatedMs.set(stepIndex, tsMs)
      // Backfill duration/TPS for preceding PLANNER_RESPONSE
      for (let prev = stepIndex - 1; prev >= Math.max(0, stepIndex - 4); prev--) {
        const prevTurn = session.turns.get(`ag-${prev}`)
        const prevStart = session.agStepCreatedMs.get(prev) ?? null
        if (prevTurn && prevStart !== null && tsMs > prevStart && prevTurn.tps === null) {
          const { durationSec, tps } = computeTps(prevStart, tsMs, prevTurn.output + prevTurn.reasoning)
          if (durationSec !== null && tps !== null) {
            prevTurn.durationSec = durationSec
            prevTurn.tps = tps
          }
          if (tsMs > prevTurn.endMs) prevTurn.endMs = tsMs
          break
        }
      }
    }

    if (stepIndex >= session.maxAgStepIndex) {
      session.maxAgStepIndex = stepIndex
      if (stepType === 'USER_INPUT') {
        session.state = 'working'
        session.waitingReason = null
        session.waitingKind = null
      } else if (stepType === 'ERROR_MESSAGE' && stepStatus === 'DONE') {
        session.state = 'done'
        session.waitingReason = null
        session.waitingKind = null
      } else if (stepType === 'PLANNER_RESPONSE') {
        const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : []
        const askCall = toolCalls.find((tc) => {
          const name = String((tc as { name?: unknown } | null)?.name || '')
          return name === 'ask_question' || name.endsWith(':ask_question')
        }) as { args?: unknown; arguments?: unknown } | undefined
        if (askCall) {
          session.state = 'waiting'
          session.waitingKind = 'question'
          let reason = '有问题等你选择确认'
          const rawArgs = askCall.args ?? askCall.arguments
          let parsedArgs: { questions?: Array<{ question?: unknown }> } | null = null
          if (typeof rawArgs === 'string') {
            try { parsedArgs = JSON.parse(rawArgs) as { questions?: Array<{ question?: unknown }> } } catch { parsedArgs = null }
          } else if (rawArgs && typeof rawArgs === 'object') {
            parsedArgs = rawArgs as { questions?: Array<{ question?: unknown }> }
          }
          const q = String(parsedArgs?.questions?.[0]?.question || '').trim()
          if (q) reason = q.length > 48 ? `${q.slice(0, 47)}…` : q
          session.waitingReason = reason
        } else if (toolCalls.length === 0 && (stepStatus === 'DONE' || stepStatus === 'ERROR' || stepStatus === 'CANCELED')) {
          session.state = 'done'
          session.waitingReason = null
          session.waitingKind = null
        } else {
          session.state = 'working'
          session.waitingReason = null
          session.waitingKind = null
        }
      }
    }

    if (stepType === 'USER_INPUT') {
      if (tsMs) session.lastStartMs = tsMs
      const content = typeof obj.content === 'string' ? obj.content : ''
      if (!session.title && content) {
        const clean = extractUserTitle(content)
        if (clean) session.title = clean
      }
      if (!session.cwd && content) {
        const m =
          content.match(/Command Working Directory:\s*([^\r\n]+)/) ||
          content.match(/Active Workspaces:\s*\r?\n-\s*([^\r\n]+)/)
        if (m?.[1]?.trim()) session.cwd = m[1].trim()
      }
      continue
    }

    if (stepType === 'PLANNER_RESPONSE') {
      // Check update_steps tool calls for AI checklist
      const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : []
      for (const tc of toolCalls) {
        if (!tc || typeof tc !== 'object') continue
        const rec = tc as { name?: unknown; args?: unknown; arguments?: unknown }
        const name = String(rec.name || '')
        if (name === 'update_steps' || name.endsWith(':update_steps')) {
          let payloadObj: { steps?: unknown } | null = null
          const rawArgs = rec.args ?? rec.arguments
          if (typeof rawArgs === 'string') {
            try { payloadObj = JSON.parse(rawArgs) as { steps?: unknown } } catch { payloadObj = null }
          } else if (rawArgs && typeof rawArgs === 'object') {
            payloadObj = rawArgs as { steps?: unknown }
          }
          if (Array.isArray(payloadObj?.steps)) {
            session.aiTodos = payloadObj.steps
              .map((s, idx) => {
                const sr = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>
                const text = String(sr.title || sr.text || '').trim()
                if (!text) return null
                return { id: `ag-step-${idx}`, text, status: normalizeTodoStatus(sr.status) }
              })
              .filter((x): x is AiTodoItem => Boolean(x))
          }
        }
      }

      if (typeof obj.model === 'string' && obj.model.trim()) {
        session.model = obj.model.trim()
        const suffix = session.model.match(/-(minimal|low|medium|high|xhigh|max)$/i)?.[1]
        if (suffix) session.reasoningEffort = suffix.toLowerCase()
      }

      const input = Math.max(0, Number(obj.input_tokens) || 0)
      const cacheRead = Math.max(0, Number(obj.cache_read_tokens) || 0)
      const cacheWrite = Math.max(0, Number(obj.cache_write_tokens) || 0)
      const output = Math.max(0, Number(obj.output_tokens) || 0)
      const reasoning = Math.max(0, Number(obj.thoughts_tokens ?? obj.reasoning_tokens) || 0)
      const total = input + cacheRead + cacheWrite + output + reasoning
      if (total <= 0) continue

      // Verified on live AGY logs: input_tokens is uncached input, cache_read_tokens is cached prompt
      const promptCtx = input + cacheRead + cacheWrite
      if (promptCtx > 0) {
        session.contextUsed = promptCtx
        session.contextCacheRead = cacheRead
        session.contextUncached = input + cacheWrite
      }

      const turnStart = tsMs ?? session.updatedAt
      const isTrailing = isFinalBatch && i === lines.length - 1 && stepIndex >= session.maxAgStepIndex
      const endMs =
        isTrailing && session.mtimeMs > turnStart && session.mtimeMs - turnStart <= 180_000
          ? Math.round(session.mtimeMs)
          : turnStart
      const { durationSec, tps } = computeTps(
        endMs > turnStart ? turnStart : session.lastStartMs,
        endMs,
        output + reasoning
      )
      session.turns.set(`ag-${stepIndex}`, {
        key: `ag-${stepIndex}`,
        endMs,
        input,
        cacheRead,
        cacheWrite,
        output,
        reasoning,
        total,
        durationSec,
        tps
      })
      session.lastStartMs = endMs
      continue
    }

    if (tsMs) session.lastStartMs = tsMs
  }
}

function applyLinesForAgent(session: ParsedSession, lines: string[], isFinalBatch = true): void {
  if (session.agent === 'claude') applyClaudeLines(session, lines)
  else if (session.agent === 'codex') applyCodexLines(session, lines)
  else applyAntigravityLines(session, lines, isFinalBatch)
}

function applyOversizeForAgent(session: ParsedSession, head: string, tail: string): void {
  if (session.agent === 'claude') applyOversizeClaudeLine(session, head, tail)
  else if (session.agent === 'codex') applyOversizeCodexLine(session, head)
  else applyOversizeAntigravityLine(session, head)
}

/**
 * Historical-only usage ingestion for Phase 2 background scan of Claude/Antigravity middle ranges.
 * Adds turns to `session.turns` without mutating fresher Tail state (contextUsed/state/aiTodos/model).
 */
function applyMiddleUsageOnlyLine(session: ParsedSession, line: string): void {
  if (session.agent === 'claude') {
    if (!line.includes('"usage"') || !line.includes('"assistant"')) return
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    if (obj.type !== 'assistant') return
    const msg = obj.message as { id?: unknown; model?: unknown; usage?: Record<string, unknown> } | undefined
    if (!msg || typeof msg !== 'object' || msg.model === '<synthetic>') return
    const usage = msg.usage
    if (!usage || typeof usage !== 'object') return

    const input = Math.max(0, Number(usage.input_tokens) || 0)
    const output = Math.max(0, Number(usage.output_tokens) || 0)
    const cacheRead = Math.max(0, Number(usage.cache_read_input_tokens) || 0)
    const cacheWrite = Math.max(0, Number(usage.cache_creation_input_tokens) || 0)
    const total = input + output + cacheRead + cacheWrite
    if (total <= 0) return

    const endMs = parseIsoMs(obj.timestamp) ?? session.updatedAt
    const turnKey =
      typeof msg.id === 'string' && msg.id
        ? msg.id
        : typeof obj.uuid === 'string' && obj.uuid
          ? obj.uuid
          : `claude-mid-${session.turns.size}-${endMs}`
    const prev = session.turns.get(turnKey)
    if (prev && (prev.endMs > endMs || (prev.endMs === endMs && prev.total >= total))) return
    session.turns.set(turnKey, {
      key: turnKey,
      endMs,
      input,
      cacheRead,
      cacheWrite,
      output,
      reasoning: 0,
      total,
      durationSec: prev?.durationSec ?? null,
      tps: prev?.tps ?? null
    })
    return
  }

  if (session.agent === 'antigravity') {
    if (!line.includes('"PLANNER_RESPONSE"')) return
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    if (obj.type !== 'PLANNER_RESPONSE') return
    const input = Math.max(0, Number(obj.input_tokens) || 0)
    const cacheRead = Math.max(0, Number(obj.cache_read_tokens) || 0)
    const cacheWrite = Math.max(0, Number(obj.cache_write_tokens) || 0)
    const output = Math.max(0, Number(obj.output_tokens) || 0)
    const reasoning = Math.max(0, Number(obj.thoughts_tokens ?? obj.reasoning_tokens) || 0)
    const total = input + cacheRead + cacheWrite + output + reasoning
    if (total <= 0) return

    const hasIdx = typeof obj.step_index === 'number' && Number.isFinite(obj.step_index)
    const stepIndex = hasIdx ? (obj.step_index as number) : session.turns.size
    const turnKey = `ag-${stepIndex}`
    const endMs = parseIsoMs(obj.created_at) ?? session.updatedAt
    const prev = session.turns.get(turnKey)
    if (prev && (prev.endMs > endMs || (prev.endMs === endMs && prev.total >= total))) return
    session.turns.set(turnKey, {
      key: turnKey,
      endMs,
      input,
      cacheRead,
      cacheWrite,
      output,
      reasoning,
      total,
      durationSec: prev?.durationSec ?? null,
      tps: prev?.tps ?? null
    })
  }
}

// ---------- Async directory discovery with mtime cache ----------

interface DirCacheEntry {
  dirMtimeMs: number
  subdirs: string[]
  candidateFiles: string[]
  hasRecentFiles: boolean
  lastFileCheckAt: number
}

interface BrainConvCacheEntry {
  transcriptPath: string | null
  lastMtimeMs: number
  lastSizeBytes: number
  lastCheckedAt: number
  dirMtimeMs: number
}

export class DiscoveryCache {
  readonly dirs = new Map<string, DirCacheEntry>()
  readonly brainConvs = new Map<string, BrainConvCacheEntry>()
  readonly brainRoots = new Set<string>()
  dirReaddirCount = 0
  dirCacheHits = 0
}

function buildDiscoveredRecord(
  agent: AgentKind,
  fullPath: string,
  fileName: string,
  mtimeMs: number,
  sizeBytes: number
): DiscoveredTranscript {
  let sessionIdHint = fileName.replace(/\.jsonl$/i, '')
  let isSubagentHint = false
  if (agent === 'antigravity') {
    // .../<convId>/.system_generated/logs/transcript.jsonl
    const parts = fullPath.split(path.sep)
    const sysIdx = parts.lastIndexOf('.system_generated')
    if (sysIdx > 0) sessionIdHint = parts[sysIdx - 1]
    else sessionIdHint = path.basename(path.dirname(fullPath))
  } else if (agent === 'claude') {
    isSubagentHint = fullPath.includes(`${path.sep}subagents${path.sep}`) || fileName.startsWith('agent-')
  } else if (agent === 'codex') {
    const m = fileName.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)
    if (m) sessionIdHint = m[1]
  }
  return {
    agent,
    filePath: fullPath,
    sessionIdHint,
    mtimeMs,
    sizeBytes,
    isSubagentHint
  }
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return
  const concurrency = Math.max(1, Math.min(limit, items.length))
  let nextIdx = 0
  const runners: Array<Promise<void>> = []
  for (let i = 0; i < concurrency; i++) {
    runners.push(
      (async () => {
        while (nextIdx < items.length) {
          const idx = nextIdx++
          await worker(items[idx])
        }
      })()
    )
  }
  await Promise.all(runners)
}

interface WalkOptions {
  cutoffMs: number
  now: number
  forceRevalidate: boolean
  staleRevalidateMs: number
  cache: DiscoveryCache
}

/**
 * Direct probe for Antigravity `brain/` roots:
 * reads `<brain>/<convId>` once (cached by brain dir mtime) and directly stats
 * `<convId>/.system_generated/logs/transcript.jsonl` (falling back to `<convId>/transcript.jsonl`),
 * avoiding recursion into tens of thousands of `.system_generated/steps/` and `scratch/` directories.
 */
async function scanAntigravityBrainRoot(
  brainRoot: string,
  out: DiscoveredTranscript[],
  opts: WalkOptions
): Promise<void> {
  let rootStat: { mtimeMs: number; isDirectory: () => boolean }
  try {
    rootStat = await fsp.stat(brainRoot)
  } catch {
    opts.cache.dirs.delete(brainRoot)
    opts.cache.brainRoots.delete(brainRoot)
    return
  }
  if (!rootStat.isDirectory()) return
  opts.cache.brainRoots.add(brainRoot)

  let cached = opts.cache.dirs.get(brainRoot)
  let convDirs: string[]
  if (cached && cached.dirMtimeMs === rootStat.mtimeMs) {
    opts.cache.dirCacheHits++
    convDirs = cached.subdirs
  } else {
    let entries
    try {
      entries = await fsp.readdir(brainRoot, { withFileTypes: true })
      opts.cache.dirReaddirCount++
    } catch {
      return
    }
    convDirs = []
    for (const ent of entries) {
      if (ent.isDirectory() && !IGNORED_DIR_NAMES.has(ent.name)) {
        convDirs.push(ent.name)
      }
    }
    cached = {
      dirMtimeMs: rootStat.mtimeMs,
      subdirs: convDirs,
      candidateFiles: [],
      hasRecentFiles: false,
      lastFileCheckAt: opts.now
    }
    opts.cache.dirs.set(brainRoot, cached)
  }

  let anyRecent = false
  await runWithConcurrency(convDirs, WALK_CONCURRENCY, async (convName) => {
    const convDir = path.join(brainRoot, convName)
    const prev = opts.cache.brainConvs.get(convDir)

    if (prev && !opts.forceRevalidate) {
      const wasRecent = prev.transcriptPath !== null && prev.lastMtimeMs >= opts.cutoffMs
      const recentlyCreatedMissing =
        prev.transcriptPath === null && opts.now - prev.dirMtimeMs <= RECENT_MISSING_BRAIN_MS
      const dueForRevalidate = opts.now - prev.lastCheckedAt >= opts.staleRevalidateMs
      if (!wasRecent && !recentlyCreatedMissing && !dueForRevalidate) {
        return
      }
    }

    const candidates = prev?.transcriptPath
      ? [prev.transcriptPath]
      : [
          path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl'),
          path.join(convDir, 'transcript.jsonl')
        ]

    let matchedPath: string | null = null
    let matchedMtime = 0
    let matchedSize = 0
    for (const candidate of candidates) {
      try {
        const st = await fsp.stat(candidate)
        if (st.isFile()) {
          matchedPath = candidate
          matchedMtime = st.mtimeMs
          matchedSize = st.size
          break
        }
      } catch {
        // try next candidate
      }
    }

    let dirMtimeMs = prev?.dirMtimeMs ?? 0
    if (!matchedPath && dirMtimeMs === 0) {
      try {
        dirMtimeMs = (await fsp.stat(convDir)).mtimeMs
      } catch {
        opts.cache.brainConvs.delete(convDir)
        return
      }
    }

    opts.cache.brainConvs.set(convDir, {
      transcriptPath: matchedPath,
      lastMtimeMs: matchedMtime,
      lastSizeBytes: matchedSize,
      lastCheckedAt: opts.now,
      dirMtimeMs
    })

    if (matchedPath && matchedSize >= 16 && matchedMtime >= opts.cutoffMs) {
      anyRecent = true
      out.push(buildDiscoveredRecord('antigravity', matchedPath, 'transcript.jsonl', matchedMtime, matchedSize))
    }
  })

  cached.hasRecentFiles = anyRecent
  cached.lastFileCheckAt = opts.now
}

function isCandidateFilename(agent: AgentKind, fileName: string): boolean {
  if (agent === 'antigravity') return fileName === 'transcript.jsonl'
  if (!fileName.endsWith('.jsonl')) return false
  if (agent === 'codex' && fileName === 'session_index.jsonl') return false
  return true
}

async function walkJsonlAsync(
  root: string,
  agent: AgentKind,
  out: DiscoveredTranscript[],
  maxDepth: number,
  opts: WalkOptions,
  depth = 0
): Promise<void> {
  if (depth > maxDepth) return
  if (agent === 'antigravity' && path.basename(root) === 'brain') {
    await scanAntigravityBrainRoot(root, out, opts)
    return
  }

  let dirStat: { mtimeMs: number; isDirectory: () => boolean }
  try {
    dirStat = await fsp.stat(root)
  } catch {
    opts.cache.dirs.delete(root)
    return
  }
  if (!dirStat.isDirectory()) return

  let cached = opts.cache.dirs.get(root)
  let cacheHit = false
  if (cached && cached.dirMtimeMs === dirStat.mtimeMs) {
    opts.cache.dirCacheHits++
    cacheHit = true
  } else {
    let entries
    try {
      entries = await fsp.readdir(root, { withFileTypes: true })
      opts.cache.dirReaddirCount++
    } catch {
      return
    }
    const subdirs: string[] = []
    const candidateFiles: string[] = []
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (IGNORED_DIR_NAMES.has(ent.name)) continue
        subdirs.push(ent.name)
      } else if (ent.isFile() && isCandidateFilename(agent, ent.name)) {
        candidateFiles.push(ent.name)
      }
    }
    cached = {
      dirMtimeMs: dirStat.mtimeMs,
      subdirs,
      candidateFiles,
      hasRecentFiles: cached?.hasRecentFiles ?? true,
      lastFileCheckAt: 0
    }
    opts.cache.dirs.set(root, cached)
  }

  const shouldStatFiles =
    cached.candidateFiles.length > 0 &&
    (!cacheHit ||
      opts.forceRevalidate ||
      cached.hasRecentFiles ||
      opts.now - cached.lastFileCheckAt >= opts.staleRevalidateMs)

  if (shouldStatFiles) {
    let anyRecent = false
    await runWithConcurrency(cached.candidateFiles, WALK_CONCURRENCY, async (fileName) => {
      const full = path.join(root, fileName)
      try {
        const st = await fsp.stat(full)
        if (!st.isFile() || st.size < 16 || st.mtimeMs < opts.cutoffMs) return
        anyRecent = true
        out.push(buildDiscoveredRecord(agent, full, fileName, st.mtimeMs, st.size))
      } catch {
        // ignore removed/unreadable file
      }
    })
    cached.hasRecentFiles = anyRecent
    cached.lastFileCheckAt = opts.now
  }

  if (depth < maxDepth && cached.subdirs.length > 0) {
    await runWithConcurrency(cached.subdirs, WALK_CONCURRENCY, async (sub) => {
      await walkJsonlAsync(path.join(root, sub), agent, out, maxDepth, opts, depth + 1)
    })
  }
}

export async function discoverRecentTranscripts(
  homeDir = os.homedir(),
  orcaDataDir = process.env.ORCA_USER_DATA_PATH?.trim() || path.join(homeDir, 'Library', 'Application Support', 'orca'),
  now = Date.now(),
  cache = new DiscoveryCache(),
  forceRevalidate = false,
  staleRevalidateMs = STALE_REVALIDATE_MS
): Promise<DiscoveredTranscript[]> {
  const cutoffMs = now - SEVEN_DAYS_MS
  const found: DiscoveredTranscript[] = []
  const opts: WalkOptions = {
    cutoffMs,
    now,
    forceRevalidate,
    staleRevalidateMs,
    cache
  }

  const useEnvOverrides = path.resolve(homeDir) === path.resolve(os.homedir())
  const claudeDir = (useEnvOverrides ? process.env.CLAUDE_CONFIG_DIR?.trim() : '') || path.join(homeDir, '.claude')
  const codexHome = (useEnvOverrides ? process.env.CODEX_HOME?.trim() : '') || path.join(homeDir, '.codex')
  const geminiDir = path.join(homeDir, '.gemini')

  const agBrainRoots: string[] = []
  try {
    const geminiStat = await fsp.stat(geminiDir)
    let cachedGemini = cache.dirs.get(geminiDir)
    let agDirs: string[]
    if (cachedGemini && cachedGemini.dirMtimeMs === geminiStat.mtimeMs) {
      cache.dirCacheHits++
      agDirs = cachedGemini.subdirs
    } else {
      const ents = await fsp.readdir(geminiDir, { withFileTypes: true })
      cache.dirReaddirCount++
      agDirs = ents
        .filter((ent) => ent.isDirectory() && ent.name.startsWith('antigravity'))
        .map((ent) => ent.name)
      cachedGemini = {
        dirMtimeMs: geminiStat.mtimeMs,
        subdirs: agDirs,
        candidateFiles: [],
        hasRecentFiles: false,
        lastFileCheckAt: now
      }
      cache.dirs.set(geminiDir, cachedGemini)
    }
    for (const dirName of agDirs) {
      agBrainRoots.push(path.join(geminiDir, dirName, 'brain'))
    }
  } catch {
    // ignore missing .gemini
  }

  const tasks: Array<Promise<void>> = [
    walkJsonlAsync(path.join(claudeDir, 'projects'), 'claude', found, 4, opts),
    walkJsonlAsync(path.join(codexHome, 'sessions'), 'codex', found, 5, opts),
    walkJsonlAsync(path.join(orcaDataDir, 'codex-runtime-home', 'sessions'), 'codex', found, 5, opts),
    walkJsonlAsync(path.join(orcaDataDir, 'codex-accounts'), 'codex', found, 6, opts),
    walkJsonlAsync(path.join(orcaDataDir, 'antigravity-chat'), 'antigravity', found, 5, opts),
    walkJsonlAsync(path.join(orcaDataDir, 'antigravity-accounts'), 'antigravity', found, 6, opts),
    ...agBrainRoots.map((brainRoot) => scanAntigravityBrainRoot(brainRoot, found, opts))
  ]

  await Promise.all(tasks)

  // Deduplicate by filePath (keep freshest)
  const dedup = new Map<string, DiscoveredTranscript>()
  for (const item of found) {
    const prev = dedup.get(item.filePath)
    if (!prev || item.mtimeMs > prev.mtimeMs || item.sizeBytes > prev.sizeBytes) {
      dedup.set(item.filePath, item)
    }
  }
  const result = Array.from(dedup.values())
  result.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return result
}

// ---------- Bounded Buffer-level async streaming scanner ----------

interface StreamRangeResult {
  bytesRead: number
  consumedOffset: number
  firstCompleteLineOffset: number
  stillSkipping: boolean
  oversizeLines: number
  stoppedEarly: boolean
}

interface StreamRangeParams {
  startOffset: number
  endOffset: number
  maxLineBytes: number
  skipFirstPartialLine?: boolean
  dropIncompleteTail?: boolean
  onLine: (line: string, lineStartOffset: number, lineEndOffset: number) => boolean | void
  onOversizeLine?: (head: string, tail: string, lineStartOffset: number, lineEndOffset: number) => boolean | void
}

function appendCappedTail(prevTail: Buffer, nextSeg: Buffer, cap: number): Buffer {
  if (nextSeg.length >= cap) {
    return Buffer.from(nextSeg.subarray(nextSeg.length - cap))
  }
  if (prevTail.length === 0) {
    return Buffer.from(nextSeg)
  }
  const keepPrev = Math.min(prevTail.length, cap - nextSeg.length)
  const out = Buffer.allocUnsafe(keepPrev + nextSeg.length)
  prevTail.copy(out, 0, prevTail.length - keepPrev)
  nextSeg.copy(out, keepPrev)
  return out
}

function buildHeadFromChunks(chunks: Buffer[], extra: Buffer, cap: number): Buffer {
  const out = Buffer.allocUnsafe(cap)
  let written = 0
  for (const c of chunks) {
    if (written >= cap) break
    const n = Math.min(c.length, cap - written)
    c.copy(out, written, 0, n)
    written += n
  }
  if (written < cap && extra.length > 0) {
    const n = Math.min(extra.length, cap - written)
    extra.copy(out, written, 0, n)
    written += n
  }
  return out.subarray(0, written)
}

function buildTailFromChunks(chunks: Buffer[], extra: Buffer, cap: number): Buffer {
  let tail: Buffer = EMPTY_BUF
  for (const c of chunks) {
    tail = appendCappedTail(tail, c, cap)
  }
  if (extra.length > 0) {
    tail = appendCappedTail(tail, extra, cap)
  }
  return tail
}

async function streamFileRange(
  fh: fsp.FileHandle,
  params: StreamRangeParams
): Promise<StreamRangeResult> {
  const { startOffset, endOffset, maxLineBytes } = params
  if (endOffset <= startOffset) {
    return {
      bytesRead: 0,
      consumedOffset: startOffset,
      firstCompleteLineOffset: startOffset,
      stillSkipping: false,
      oversizeLines: 0,
      stoppedEarly: false
    }
  }

  const chunkSize = Math.min(STREAM_CHUNK_BYTES, Math.max(1024, endOffset - startOffset))
  const buf = Buffer.allocUnsafe(chunkSize)

  let pos = startOffset
  let totalBytesRead = 0
  let oversizeLines = 0
  let skippingFirst = Boolean(params.skipFirstPartialLine && startOffset > 0)
  let firstCompleteLineOffset = startOffset
  let lineStartOffset = startOffset
  let chunks: Buffer[] = []
  let lineBytes = 0
  let oversize = false
  let oversizeHead: Buffer = EMPTY_BUF
  let oversizeTail: Buffer = EMPTY_BUF
  let stoppedEarly = false

  while (pos < endOffset && !stoppedEarly) {
    const toRead = Math.min(buf.length, endOffset - pos)
    const { bytesRead } = await fh.read(buf, 0, toRead, pos)
    if (bytesRead <= 0) break

    const chunkStartPos = pos
    pos += bytesRead
    totalBytesRead += bytesRead

    let cursor = 0
    while (cursor < bytesRead && !stoppedEarly) {
      const nl = buf.indexOf(0x0a, cursor)
      const hasNl = nl !== -1 && nl < bytesRead
      const segEnd = hasNl ? nl : bytesRead

      if (skippingFirst) {
        if (hasNl) {
          skippingFirst = false
          cursor = nl + 1
          lineStartOffset = chunkStartPos + cursor
          firstCompleteLineOffset = lineStartOffset
          continue
        }
        cursor = bytesRead
        break
      }

      // Fast path: complete line contained within the current chunk
      if (lineBytes === 0 && !oversize && hasNl) {
        let cleanEnd = segEnd
        if (cleanEnd > cursor && buf[cleanEnd - 1] === 0x0d) cleanEnd--
        const len = cleanEnd - cursor
        const lineEndOffset = chunkStartPos + nl + 1
        if (len > maxLineBytes) {
          oversizeLines++
          const head = buf.subarray(cursor, cursor + Math.min(len, OVERSIZE_HEAD_BYTES)).toString('utf8')
          const tail = buf.subarray(Math.max(cursor, cleanEnd - OVERSIZE_TAIL_BYTES), cleanEnd).toString('utf8')
          if (params.onOversizeLine?.(head, tail, lineStartOffset, lineEndOffset) === false) {
            stoppedEarly = true
          }
        } else if (len > 0) {
          const line = buf.subarray(cursor, cleanEnd).toString('utf8')
          if (params.onLine(line, lineStartOffset, lineEndOffset) === false) {
            stoppedEarly = true
          }
        }
        cursor = nl + 1
        lineStartOffset = chunkStartPos + cursor
        continue
      }

      // Multi-chunk or already-oversize line
      const seg = buf.subarray(cursor, segEnd)
      if (!oversize) {
        if (lineBytes + seg.length <= maxLineBytes) {
          if (seg.length > 0) {
            chunks.push(Buffer.from(seg))
            lineBytes += seg.length
          }
        } else {
          oversize = true
          oversizeHead = buildHeadFromChunks(chunks, seg, OVERSIZE_HEAD_BYTES)
          oversizeTail = buildTailFromChunks(chunks, seg, OVERSIZE_TAIL_BYTES)
          chunks = []
          lineBytes += seg.length
        }
      } else if (seg.length > 0) {
        oversizeTail = appendCappedTail(oversizeTail, seg, OVERSIZE_TAIL_BYTES)
        lineBytes += seg.length
      }

      if (hasNl) {
        const lineEndOffset = chunkStartPos + nl + 1
        if (oversize) {
          oversizeLines++
          const head = oversizeHead.toString('utf8')
          const tail = oversizeTail.toString('utf8')
          oversize = false
          oversizeHead = EMPTY_BUF
          oversizeTail = EMPTY_BUF
          lineBytes = 0
          if (params.onOversizeLine?.(head, tail, lineStartOffset, lineEndOffset) === false) {
            stoppedEarly = true
          }
        } else {
          let fullBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, lineBytes)
          if (fullBuf.length > 0 && fullBuf[fullBuf.length - 1] === 0x0d) {
            fullBuf = fullBuf.subarray(0, fullBuf.length - 1)
          }
          chunks = []
          lineBytes = 0
          if (fullBuf.length > 0) {
            const line = fullBuf.toString('utf8')
            if (params.onLine(line, lineStartOffset, lineEndOffset) === false) {
              stoppedEarly = true
            }
          }
        }
        cursor = nl + 1
        lineStartOffset = chunkStartPos + cursor
      } else {
        cursor = bytesRead
      }
    }
  }

  let consumedOffset = pos
  if (!stoppedEarly && !skippingFirst && (lineBytes > 0 || oversize)) {
    if (params.dropIncompleteTail) {
      consumedOffset = lineStartOffset
    } else if (oversize) {
      // Flush complete trailing oversize JSON object without final newline, else defer until newline arrives
      const trimmedTail = oversizeTail.toString('utf8').trimEnd()
      const trimmedHead = oversizeHead.toString('utf8').trimStart()
      if (trimmedHead.startsWith('{') && trimmedTail.endsWith('}')) {
        oversizeLines++
        params.onOversizeLine?.(oversizeHead.toString('utf8'), oversizeTail.toString('utf8'), lineStartOffset, pos)
        consumedOffset = pos
      } else {
        consumedOffset = lineStartOffset
      }
    } else {
      let fullBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, lineBytes)
      if (fullBuf.length > 0 && fullBuf[fullBuf.length - 1] === 0x0d) {
        fullBuf = fullBuf.subarray(0, fullBuf.length - 1)
      }
      const line = fullBuf.toString('utf8')
      const trimmed = line.trim()
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        params.onLine(line, lineStartOffset, pos)
        consumedOffset = pos
      } else {
        // Keep byteOffset at the start of the incomplete trailing line so next poll reads it whole
        consumedOffset = lineStartOffset
      }
    }
  } else if (stoppedEarly) {
    consumedOffset = lineStartOffset
  }

  return {
    bytesRead: totalBytesRead,
    consumedOffset,
    firstCompleteLineOffset: skippingFirst ? pos : firstCompleteLineOffset,
    stillSkipping: skippingFirst,
    oversizeLines,
    stoppedEarly
  }
}

// ---------- Codex O(log N) boundary binary search ----------

async function probeCodexAtOffset(
  fh: fsp.FileHandle,
  offset: number,
  limitOffset: number,
  maxLineBytes: number,
  stats: TranscriptStoreStats
): Promise<{
  firstTsMs: number | null
  lastTcBeforeLimit: { tsMs: number; cum: TokenCountDetail; endOffset: number } | null
  endOffset: number
  endOffsetLineAligned: boolean
}> {
  let firstTsMs: number | null = null
  let firstLineStart: number | null = null
  let lastTc: { tsMs: number; cum: TokenCountDetail; endOffset: number } | null = null
  let linesSeen = 0

  // Stream up to limitOffset so an oversize line (>256 KB, e.g. 2-22 MB compacted record)
  // at `offset` is crossed cleanly at 64 KB buffer granularity instead of falsely returning null.
  const res = await streamFileRange(fh, {
    startOffset: offset,
    endOffset: limitOffset,
    maxLineBytes,
    skipFirstPartialLine: offset > 0,
    dropIncompleteTail: false,
    onLine: (line, lineStart, lineEnd) => {
      if (firstLineStart === null) firstLineStart = lineStart
      linesSeen++
      if (firstTsMs === null) {
        const m = line.slice(0, 120).match(RE_TIMESTAMP)
        if (m) firstTsMs = parseIsoMs(m[1])
      }
      const tc = parseCodexTokenCountLine(line)
      if (tc && tc.tsMs !== null && tc.cumulativeDetail) {
        lastTc = { tsMs: tc.tsMs, cum: tc.cumulativeDetail, endOffset: lineEnd }
        return false
      }
      // Once we have observed at least one timestamp after crossing any initial partial line,
      // bound the forward search to 80 lines or 256 KB.
      if (firstTsMs !== null && (linesSeen >= 80 || lineEnd - firstLineStart >= 256 * 1024)) {
        return false
      }
    },
    onOversizeLine: (head, _tail, lineStart, lineEnd) => {
      if (firstLineStart === null) firstLineStart = lineStart
      linesSeen++
      if (firstTsMs === null) {
        const m = head.match(RE_TIMESTAMP)
        if (m) firstTsMs = parseIsoMs(m[1])
      }
      // Stop right after capturing timestamp from an oversize line so we never scan consecutive multi-MB lines
      if (firstTsMs !== null && (linesSeen >= 2 || lineEnd - firstLineStart >= 256 * 1024)) {
        return false
      }
    }
  })

  stats.bytesReadTotal += res.bytesRead
  stats.oversizeLinesSkipped += res.oversizeLines

  return {
    firstTsMs,
    lastTcBeforeLimit: lastTc,
    endOffset: res.consumedOffset,
    endOffsetLineAligned: !res.stillSkipping
  }
}

async function findCodexCumulativeBeforeTimestamp(
  fh: fsp.FileHandle,
  lowOffset: number,
  highOffset: number,
  targetMs: number,
  maxLineBytes: number,
  stats: TranscriptStoreStats
): Promise<{ tsMs: number; cum: TokenCountDetail } | null> {
  if (highOffset <= lowOffset) return null

  let lo = lowOffset
  let loLineAligned = true
  let hi = highOffset
  let bestBefore: { tsMs: number; cum: TokenCountDetail } | null = null

  // 14 steps narrow even >1 GB files to <96 KB
  for (let step = 0; step < 14 && hi - lo > 96 * 1024; step++) {
    const mid = Math.floor((lo + hi) / 2)
    const probe = await probeCodexAtOffset(fh, mid, hi, maxLineBytes, stats)
    const sampleTs = probe.lastTcBeforeLimit?.tsMs ?? probe.firstTsMs
    if (sampleTs === null) {
      // Probed all the way from mid to hi and found zero complete timestamped lines in [mid, hi):
      // the boundary cannot lie in [mid, hi), so shrinking hi = mid is exact.
      hi = mid
      continue
    }
    if (sampleTs < targetMs) {
      if (probe.lastTcBeforeLimit && probe.lastTcBeforeLimit.tsMs < targetMs) {
        bestBefore = { tsMs: probe.lastTcBeforeLimit.tsMs, cum: probe.lastTcBeforeLimit.cum }
      }
      if (probe.endOffset > lo) {
        lo = probe.endOffset
        loLineAligned = probe.endOffsetLineAligned
      } else {
        lo = mid + 1
        loLineAligned = false
      }
    } else {
      hi = mid
    }
  }

  // Final bounded scan over the narrowed [lo, hi) window (+16 KB overlap so a token_count straddling hi is not cut)
  const finalEnd = Math.min(highOffset, hi + 16 * 1024)
  if (finalEnd > lo && finalEnd - lo <= 4 * 1024 * 1024) {
    const res = await streamFileRange(fh, {
      startOffset: lo,
      endOffset: finalEnd,
      maxLineBytes,
      skipFirstPartialLine: !loLineAligned,
      dropIncompleteTail: finalEnd < highOffset,
      onLine: (line) => {
        const tc = parseCodexTokenCountLine(line)
        if (!tc || tc.tsMs === null || !tc.cumulativeDetail) return
        if (tc.tsMs < targetMs) {
          if (!bestBefore || tc.tsMs >= bestBefore.tsMs) {
            bestBefore = { tsMs: tc.tsMs, cum: tc.cumulativeDetail }
          }
        } else {
          return false
        }
      }
    })
    stats.bytesReadTotal += res.bytesRead
    stats.oversizeLinesSkipped += res.oversizeLines
  }

  return bestBefore
}

// ---------- Session metrics ----------

export interface ComputedSessionMetrics {
  contextUsed: number
  contextMax: number
  contextPercent: number
  contextEstimatedMax: boolean
  cacheHitRate: number | null
  liveTps: number
  avgTps: number | null
  lastTurnOutput: number
  sessionUsage: TokenCountDetail
  effectiveState: RunState
}

export function computeSessionMetrics(session: ParsedSession, now = Date.now()): ComputedSessionMetrics {
  const { maxTokens, estimated } = resolveContextWindow(
    session.agent,
    session.model,
    session.explicitContextWindow,
    session.contextUsed
  )
  const contextPercent = maxTokens > 0 ? Math.min(100, Math.round((session.contextUsed / maxTokens) * 100)) : 0

  const sessionUsage = emptyTokenDetail()
  let totalDur = 0
  let totalGen = 0
  let liveDur = 0
  let liveGen = 0
  let lastTurn: TurnRecord | null = null

  for (const t of session.turns.values()) {
    addTurnToDetail(sessionUsage, t)
    if (!lastTurn || t.endMs >= lastTurn.endMs) lastTurn = t
    if (t.durationSec !== null && t.tps !== null) {
      const gen = t.output + t.reasoning
      totalDur += t.durationSec
      totalGen += gen
      if (now - t.endMs <= LIVE_TPS_WINDOW_MS) {
        liveDur += t.durationSec
        liveGen += gen
      }
    }
  }

  const avgTps = totalDur > 0 ? +(totalGen / totalDur).toFixed(1) : null
  let liveTps = 0
  if (liveDur > 0 && liveGen > 0) {
    liveTps = +(liveGen / liveDur).toFixed(1)
  } else if (
    session.state === 'working' &&
    lastTurn &&
    lastTurn.tps !== null &&
    now - lastTurn.endMs <= 20_000
  ) {
    liveTps = +lastTurn.tps.toFixed(1)
  }

  const promptDenom = session.contextCacheRead + session.contextUncached
  const cacheHitRate = promptDenom > 0 ? Math.round((session.contextCacheRead / promptDenom) * 100) : null

  let effectiveState = session.state
  if (effectiveState === 'working' && now - session.mtimeMs > WORKING_STALE_MS) {
    effectiveState = 'done'
  }

  return {
    contextUsed: session.contextUsed,
    contextMax: maxTokens,
    contextPercent,
    contextEstimatedMax: estimated,
    cacheHitRate,
    liveTps,
    avgTps,
    lastTurnOutput: lastTurn ? lastTurn.output + lastTurn.reasoning : 0,
    sessionUsage,
    effectiveState
  }
}

// ---------- TranscriptStore ----------

interface PendingMiddleScan {
  filePath: string
  session: ParsedSession
  pos: number
  endOffset: number
  skipFirstPartialLine: boolean
}

interface HotDirTarget {
  dirPath: string
  agent: AgentKind
  isBrainRoot?: boolean
  maxDepth?: number
}

function encodeClaudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9-]/g, '-')
}

function formatDateParts(ms: number): { y: string; m: string; d: string } {
  const dt = new Date(ms)
  return {
    y: String(dt.getFullYear()),
    m: String(dt.getMonth() + 1).padStart(2, '0'),
    d: String(dt.getDate()).padStart(2, '0')
  }
}

export class TranscriptStore {
  private sessionsByPath = new Map<string, ParsedSession>()
  private discoveredByPath = new Map<string, DiscoveredTranscript>()
  private discovered: DiscoveredTranscript[] = []
  private lastDiscoveryAt = 0
  private lastHotDirProbeAt = 0
  private pendingBackfill: DiscoveredTranscript[] = []
  private pendingMiddleScans: PendingMiddleScan[] = []
  private backfillTimer: ReturnType<typeof setTimeout> | null = null
  private backfillInFlight: Promise<void> | null = null
  private refreshInFlight: Promise<ParsedSession[]> | null = null
  private stopped = false

  private readonly discoveryCache = new DiscoveryCache()
  private readonly homeDir: string
  private readonly orcaDataDir: string
  private readonly opts: Required<TranscriptStoreOptions>
  private readonly stats: TranscriptStoreStats = {
    discoveryRuns: 0,
    dirReaddirCount: 0,
    dirCacheHits: 0,
    hotDirProbes: 0,
    hotDirHits: 0,
    tailWindowedReads: 0,
    oversizeLinesSkipped: 0,
    bytesReadTotal: 0
  }

  constructor(
    homeDir = os.homedir(),
    orcaDataDir = process.env.ORCA_USER_DATA_PATH?.trim() ||
      path.join(os.homedir(), 'Library', 'Application Support', 'orca'),
    options: TranscriptStoreOptions = {}
  ) {
    this.homeDir = homeDir
    this.orcaDataDir = orcaDataDir
    this.opts = {
      discoveryTtlMs: options.discoveryTtlMs ?? DISCOVERY_TTL_MS,
      hotDirProbeMs: options.hotDirProbeMs ?? HOT_DIR_PROBE_MS,
      staleRevalidateMs: options.staleRevalidateMs ?? STALE_REVALIDATE_MS,
      largeFileThresholdBytes: options.largeFileThresholdBytes ?? DEFAULT_LARGE_FILE_THRESHOLD_BYTES,
      headWindowBytes: options.headWindowBytes ?? DEFAULT_HEAD_WINDOW_BYTES,
      tailWindowBytes: options.tailWindowBytes ?? DEFAULT_TAIL_WINDOW_BYTES,
      coldTailWindowBytes: options.coldTailWindowBytes ?? DEFAULT_COLD_TAIL_WINDOW_BYTES,
      maxTailFallbackBytes: options.maxTailFallbackBytes ?? DEFAULT_MAX_TAIL_FALLBACK_BYTES,
      maxCodexHeadProbeBytes: options.maxCodexHeadProbeBytes ?? DEFAULT_MAX_CODEX_HEAD_PROBE_BYTES,
      maxLineBytes: options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
    }
  }

  getStats(): TranscriptStoreStats {
    return {
      ...this.stats,
      dirReaddirCount: this.discoveryCache.dirReaddirCount,
      dirCacheHits: this.discoveryCache.dirCacheHits
    }
  }

  stop(): void {
    this.stopped = true
    if (this.backfillTimer) {
      clearTimeout(this.backfillTimer)
      this.backfillTimer = null
    }
    this.pendingBackfill = []
    this.pendingMiddleScans = []
  }

  async waitForBackground(): Promise<void> {
    while (
      !this.stopped &&
      (this.backfillInFlight || this.backfillTimer || this.pendingBackfill.length > 0 || this.pendingMiddleScans.length > 0)
    ) {
      if (this.backfillInFlight) {
        await this.backfillInFlight
      } else {
        if (this.backfillTimer) {
          clearTimeout(this.backfillTimer)
          this.backfillTimer = null
        }
        await this.runBackfillTick()
      }
    }
  }

  async refresh(
    forceDiscovery = false,
    now = Date.now(),
    onBackfillChunk?: () => void,
    focusedWorkspacePath?: string | null
  ): Promise<ParsedSession[]> {
    this.stopped = false
    if (this.refreshInFlight && !forceDiscovery) {
      return this.refreshInFlight
    }
    const run = this.doRefresh(forceDiscovery, now, onBackfillChunk, focusedWorkspacePath)
    this.refreshInFlight = run
    try {
      return await run
    } finally {
      if (this.refreshInFlight === run) {
        this.refreshInFlight = null
      }
    }
  }

  private async doRefresh(
    forceDiscovery: boolean,
    now: number,
    onBackfillChunk?: () => void,
    focusedWorkspacePath?: string | null
  ): Promise<ParsedSession[]> {
    const needDiscovery =
      forceDiscovery ||
      this.lastDiscoveryAt === 0 ||
      now - this.lastDiscoveryAt >= this.opts.discoveryTtlMs

    if (needDiscovery) {
      this.stats.discoveryRuns++
      const discovered = await discoverRecentTranscripts(
        this.homeDir,
        this.orcaDataDir,
        now,
        this.discoveryCache,
        forceDiscovery,
        this.opts.staleRevalidateMs
      )
      this.lastDiscoveryAt = now
      this.lastHotDirProbeAt = now
      this.discovered = discovered
      this.discoveredByPath = new Map(discovered.map((f) => [f.filePath, f]))

      const validPaths = new Set(discovered.map((f) => f.filePath))
      for (const p of this.sessionsByPath.keys()) {
        if (!validPaths.has(p)) this.sessionsByPath.delete(p)
      }
      this.pendingMiddleScans = this.pendingMiddleScans.filter(
        (m) => this.sessionsByPath.get(m.filePath) === m.session
      )

      const hotCutoff = now - 6 * 3600_000
      const hotBatch: DiscoveredTranscript[] = []
      const deferred: DiscoveredTranscript[] = []

      for (let i = 0; i < discovered.length; i++) {
        const file = discovered[i]
        const existing = this.sessionsByPath.get(file.filePath)
        const isUnchanged = existing && existing.mtimeMs === file.mtimeMs && existing.sizeBytes === file.sizeBytes
        if (isUnchanged) continue
        const isHot = i < HOT_INGEST_FILE_LIMIT || (file.mtimeMs >= hotCutoff && i < 16)
        if (isHot) hotBatch.push(file)
        else deferred.push(file)
      }

      // Ingest hot sessions asynchronously (large files use Head+Tail window so each takes only a few ms)
      await runWithConcurrency(hotBatch, 4, async (file) => {
        if (this.stopped) return
        await this.ingestOne(file, true, now)
      })

      this.pendingBackfill = deferred
      if ((this.pendingBackfill.length > 0 || this.pendingMiddleScans.length > 0) && !this.backfillTimer && !this.backfillInFlight) {
        this.scheduleBackfill(onBackfillChunk)
      }
    } else {
      // 1. Live poll: async stat hottest N discovered files so active tokens land within 2s
      const hotSlice = this.discovered.slice(0, HOT_FILE_STAT_COUNT)
      let anyUpdated = false
      await runWithConcurrency(hotSlice, 8, async (item) => {
        if (this.stopped) return
        try {
          const st = await fsp.stat(item.filePath)
          if (st.mtimeMs !== item.mtimeMs || st.size !== item.sizeBytes) {
            item.mtimeMs = st.mtimeMs
            item.sizeBytes = st.size
            await this.ingestOne(item, true, now)
            anyUpdated = true
          }
        } catch {
          // ignore removed file
        }
      })

      // 2. Fast hot-dir probe: detect brand-new sessions in active directories within seconds without full walk
      if (now - this.lastHotDirProbeAt >= this.opts.hotDirProbeMs) {
        this.lastHotDirProbeAt = now
        const newlyFound = await this.probeHotDirectories(now, focusedWorkspacePath)
        if (newlyFound.length > 0) {
          anyUpdated = true
          await runWithConcurrency(newlyFound, 4, async (file) => {
            if (this.stopped) return
            await this.ingestOne(file, true, now)
          })
          if (this.pendingMiddleScans.length > 0 && !this.backfillTimer && !this.backfillInFlight) {
            this.scheduleBackfill(onBackfillChunk)
          }
        }
      }

      if (anyUpdated) {
        this.discovered.sort((a, b) => b.mtimeMs - a.mtimeMs)
      }
    }

    return Array.from(this.sessionsByPath.values())
  }

  private collectHotDirTargets(now: number, focusedWorkspacePath?: string | null): HotDirTarget[] {
    const targets = new Map<string, HotDirTarget>()
    const add = (t: HotDirTarget): void => {
      if (!targets.has(t.dirPath)) targets.set(t.dirPath, t)
    }

    const useEnvOverrides = path.resolve(this.homeDir) === path.resolve(os.homedir())
    const claudeProjects = path.join(
      (useEnvOverrides ? process.env.CLAUDE_CONFIG_DIR?.trim() : '') || path.join(this.homeDir, '.claude'),
      'projects'
    )
    add({ dirPath: claudeProjects, agent: 'claude', maxDepth: 1 })
    if (focusedWorkspacePath) {
      const encoded = encodeClaudeProjectDirName(focusedWorkspacePath)
      add({ dirPath: path.join(claudeProjects, encoded), agent: 'claude', maxDepth: 2 })
    }

    const codexRoots = [
      path.join((useEnvOverrides ? process.env.CODEX_HOME?.trim() : '') || path.join(this.homeDir, '.codex'), 'sessions'),
      path.join(this.orcaDataDir, 'codex-runtime-home', 'sessions')
    ]
    const todayParts = formatDateParts(now)
    const yestParts = formatDateParts(now - 24 * 3600_000)
    for (const root of codexRoots) {
      add({ dirPath: path.join(root, todayParts.y, todayParts.m, todayParts.d), agent: 'codex', maxDepth: 0 })
      add({ dirPath: path.join(root, todayParts.y, todayParts.m), agent: 'codex', maxDepth: 1 })
      if (yestParts.d !== todayParts.d) {
        add({ dirPath: path.join(root, yestParts.y, yestParts.m, yestParts.d), agent: 'codex', maxDepth: 0 })
      }
    }

    for (const brainRoot of this.discoveryCache.brainRoots) {
      add({ dirPath: brainRoot, agent: 'antigravity', isBrainRoot: true })
    }
    // Also ensure default ~/.gemini/antigravity/brain is probed even if empty on initial scan
    add({ dirPath: path.join(this.homeDir, '.gemini', 'antigravity', 'brain'), agent: 'antigravity', isBrainRoot: true })

    // Parent dirs of top 5 freshest sessions
    for (const item of this.discovered.slice(0, 5)) {
      if (item.agent === 'antigravity') continue
      add({ dirPath: path.dirname(item.filePath), agent: item.agent, maxDepth: 1 })
    }

    return Array.from(targets.values())
  }

  private async probeHotDirectories(
    now: number,
    focusedWorkspacePath?: string | null
  ): Promise<DiscoveredTranscript[]> {
    const cutoffMs = now - SEVEN_DAYS_MS
    const targets = this.collectHotDirTargets(now, focusedWorkspacePath)
    const discovered: DiscoveredTranscript[] = []
    const opts: WalkOptions = {
      cutoffMs,
      now,
      forceRevalidate: false,
      staleRevalidateMs: this.opts.staleRevalidateMs,
      cache: this.discoveryCache
    }

    await runWithConcurrency(targets, 8, async (target) => {
      if (this.stopped) return
      this.stats.hotDirProbes++
      let st: { mtimeMs: number; isDirectory: () => boolean }
      try {
        st = await fsp.stat(target.dirPath)
      } catch {
        return
      }
      if (!st.isDirectory()) return

      const cached = this.discoveryCache.dirs.get(target.dirPath)
      const hasRecentlyPendingBrain =
        target.isBrainRoot &&
        Array.from(this.discoveryCache.brainConvs.entries()).some(
          ([convDir, info]) =>
            convDir.startsWith(target.dirPath + path.sep) &&
            info.transcriptPath === null &&
            now - info.dirMtimeMs <= RECENT_MISSING_BRAIN_MS
        )

      if (cached && cached.dirMtimeMs === st.mtimeMs && !hasRecentlyPendingBrain) {
        return
      }

      this.stats.hotDirHits++
      if (target.isBrainRoot) {
        await scanAntigravityBrainRoot(target.dirPath, discovered, opts)
      } else {
        await walkJsonlAsync(target.dirPath, target.agent, discovered, target.maxDepth ?? 1, opts)
      }
    })

    const changed: DiscoveredTranscript[] = []
    for (const item of discovered) {
      const existing = this.discoveredByPath.get(item.filePath)
      if (!existing) {
        this.discoveredByPath.set(item.filePath, item)
        this.discovered.push(item)
        changed.push(item)
      } else if (existing.mtimeMs !== item.mtimeMs || existing.sizeBytes !== item.sizeBytes) {
        existing.mtimeMs = item.mtimeMs
        existing.sizeBytes = item.sizeBytes
        changed.push(existing)
      }
    }
    return changed
  }

  private async ingestOne(file: DiscoveredTranscript, isHot: boolean, now: number): Promise<void> {
    let session = this.sessionsByPath.get(file.filePath)
    if (!session) {
      session = createParsedSession(file)
      this.sessionsByPath.set(file.filePath, session)
    } else if (file.sizeBytes < session.byteOffset) {
      // File truncated/rewritten: replace with a fresh ParsedSession instance so any
      // in-flight background middle scan bound to the old instance cannot pollute it.
      session = createParsedSession(file)
      this.sessionsByPath.set(file.filePath, session)
      this.pendingMiddleScans = this.pendingMiddleScans.filter((m) => m.filePath !== file.filePath)
    } else if (file.mtimeMs === session.mtimeMs && file.sizeBytes === session.sizeBytes && session.byteOffset > 0) {
      return
    }

    session.mtimeMs = file.mtimeMs
    session.sizeBytes = file.sizeBytes

    const delta = file.sizeBytes - session.byteOffset
    if (delta <= 0) return

    if (session.byteOffset === 0 && file.sizeBytes > this.opts.largeFileThresholdBytes) {
      await this.ingestLargeFileInitial(session, file, isHot, now)
    } else {
      await this.ingestIncrementalRange(session, file)
    }
  }

  private async ingestIncrementalRange(session: ParsedSession, file: DiscoveredTranscript): Promise<void> {
    let fh: fsp.FileHandle | null = null
    try {
      fh = await fsp.open(file.filePath, 'r')
      const batch: string[] = []
      const res = await streamFileRange(fh, {
        startOffset: session.byteOffset,
        endOffset: file.sizeBytes,
        maxLineBytes: this.opts.maxLineBytes,
        skipFirstPartialLine: false,
        dropIncompleteTail: false,
        onLine: (line) => {
          batch.push(line)
          if (batch.length >= 64) {
            applyLinesForAgent(session, batch, false)
            batch.length = 0
          }
        },
        onOversizeLine: (head, tail) => {
          if (batch.length > 0) {
            applyLinesForAgent(session, batch, false)
            batch.length = 0
          }
          applyOversizeForAgent(session, head, tail)
        }
      })
      if (batch.length > 0) {
        applyLinesForAgent(session, batch, true)
      }
      session.byteOffset = res.consumedOffset
      session.lineCarry = ''
      this.stats.bytesReadTotal += res.bytesRead
      this.stats.oversizeLinesSkipped += res.oversizeLines
    } catch {
      // Ignore transient file read errors while an agent is rotating a log
    } finally {
      if (fh) {
        try { await fh.close() } catch { /* ignore */ }
      }
    }
  }

  private async ingestLargeFileInitial(
    session: ParsedSession,
    file: DiscoveredTranscript,
    isHot: boolean,
    now: number
  ): Promise<void> {
    this.stats.tailWindowedReads++
    const fileSize = file.sizeBytes
    let fh: fsp.FileHandle | null = null
    try {
      fh = await fsp.open(file.filePath, 'r')

      // 1. Head pass: capture metadata, session title, cwd, initial model (and for Codex, first token_count baseline)
      let headLastCum: TokenCountDetail | null = null
      let headLastTsMs: number | null = null
      let headSawFirstCodexTc = false
      const initialHeadLimit = Math.min(fileSize, this.opts.headWindowBytes)

      const runHeadRange = async (rangeStart: number, rangeEnd: number, stopOnFirstCodexTc: boolean): Promise<number> => {
        const headBatch: string[] = []
        const res = await streamFileRange(fh!, {
          startOffset: rangeStart,
          endOffset: rangeEnd,
          maxLineBytes: this.opts.maxLineBytes,
          skipFirstPartialLine: false,
          dropIncompleteTail: rangeEnd < fileSize,
          onLine: (line) => {
            if (session.agent === 'codex') {
              const tc = parseCodexTokenCountLine(line)
              if (tc && tc.cumulativeDetail) {
                headLastCum = tc.cumulativeDetail
                if (tc.tsMs !== null) headLastTsMs = tc.tsMs
                headSawFirstCodexTc = true
              }
            }
            headBatch.push(line)
            if (headBatch.length >= 64) {
              applyLinesForAgent(session, headBatch, false)
              headBatch.length = 0
            }
            if (stopOnFirstCodexTc && headSawFirstCodexTc) {
              return false
            }
          },
          onOversizeLine: (head, tail) => {
            if (headBatch.length > 0) {
              applyLinesForAgent(session, headBatch, false)
              headBatch.length = 0
            }
            applyOversizeForAgent(session, head, tail)
          }
        })
        if (headBatch.length > 0) {
          applyLinesForAgent(session, headBatch, res.consumedOffset >= fileSize)
        }
        this.stats.bytesReadTotal += res.bytesRead
        this.stats.oversizeLinesSkipped += res.oversizeLines
        return res.consumedOffset
      }

      let headEnd = await runHeadRange(0, initialHeadLimit, false)
      // For Codex, if initial context exceeded headWindowBytes before first token_count,
      // continue streaming until the first token_count (capped at maxCodexHeadProbeBytes)
      if (session.agent === 'codex' && !headSawFirstCodexTc && headEnd < fileSize) {
        const probeLimit = Math.min(fileSize, Math.max(initialHeadLimit, this.opts.maxCodexHeadProbeBytes))
        if (probeLimit > headEnd) {
          headEnd = await runHeadRange(headEnd, probeLimit, true)
        }
      }
      if (headEnd >= fileSize) {
        session.byteOffset = headEnd
        return
      }

      // 2. Tail pass (with adaptive backward expansion if latest usage turn sits behind a huge tool output)
      const baseTailWindow = isHot ? this.opts.tailWindowBytes : this.opts.coldTailWindowBytes
      let tailWindow = Math.max(baseTailWindow, 64 * 1024)
      let tailStart = Math.max(headEnd, fileSize - tailWindow)

      let tailFirstTc: CodexUsageSnapshot | null = null
      const runTailRead = async (
        rangeStart: number,
        rangeEnd: number,
        isFinalEdge: boolean
      ): Promise<{ consumedOffset: number; firstCompleteLineOffset: number }> => {
        const tailBatch: string[] = []
        const res = await streamFileRange(fh!, {
          startOffset: rangeStart,
          endOffset: rangeEnd,
          maxLineBytes: this.opts.maxLineBytes,
          skipFirstPartialLine: rangeStart > headEnd,
          dropIncompleteTail: !isFinalEdge,
          onLine: (line) => {
            if (session.agent === 'codex' && !tailFirstTc) {
              const tc = parseCodexTokenCountLine(line)
              if (tc && tc.cumulativeDetail) tailFirstTc = tc
            }
            tailBatch.push(line)
            if (tailBatch.length >= 64) {
              applyLinesForAgent(session, tailBatch, false)
              tailBatch.length = 0
            }
          },
          onOversizeLine: (head, tail) => {
            if (tailBatch.length > 0) {
              applyLinesForAgent(session, tailBatch, false)
              tailBatch.length = 0
            }
            applyOversizeForAgent(session, head, tail)
          }
        })
        if (tailBatch.length > 0) {
          applyLinesForAgent(session, tailBatch, isFinalEdge)
        }
        this.stats.bytesReadTotal += res.bytesRead
        this.stats.oversizeLinesSkipped += res.oversizeLines
        return {
          consumedOffset: res.consumedOffset,
          firstCompleteLineOffset: res.firstCompleteLineOffset
        }
      }

      // Reset contextUsed to detect whether Tail itself observed a usage turn
      const contextBeforeTail = session.contextUsed
      session.contextUsed = 0
      let tailRead = await runTailRead(tailStart, fileSize, true)

      // Adaptive fallback: if initial tail had no usage turn (e.g., giant tool output at EOF),
      // expand backward and re-scan [tailStart, fileSize) in chronological order so no boundary line is dropped.
      while (
        session.contextUsed === 0 &&
        tailStart > headEnd &&
        fileSize - tailStart < this.opts.maxTailFallbackBytes
      ) {
        tailWindow = Math.min(this.opts.maxTailFallbackBytes, tailWindow * 4)
        tailStart = Math.max(headEnd, fileSize - tailWindow)
        tailFirstTc = null
        tailRead = await runTailRead(tailStart, fileSize, true)
      }
      if (session.contextUsed === 0 && contextBeforeTail > 0) {
        session.contextUsed = contextBeforeTail
      }

      session.byteOffset = tailRead.consumedOffset
      session.lineCarry = ''

      // 3. Reconcile skipped middle [headEnd, tailFirstCompleteLineOffset)
      const middleEnd = Math.max(tailStart, tailRead.firstCompleteLineOffset)
      if (middleEnd > headEnd) {
        if (session.agent === 'codex') {
          await this.reconcileCodexMiddle(
            fh,
            session,
            headEnd,
            middleEnd,
            headLastCum,
            headLastTsMs,
            tailFirstTc,
            now
          )
        } else if (fileSize <= BACKGROUND_MIDDLE_MAX_FILE_BYTES) {
          // Queue gentle streaming usage scan of [headEnd, middleEnd) for Claude/Antigravity
          this.pendingMiddleScans.push({
            filePath: file.filePath,
            session,
            pos: headEnd,
            endOffset: middleEnd,
            skipFirstPartialLine: false
          })
        }
      }
    } catch {
      // Ignore transient file read errors while an agent is rotating a log
    } finally {
      if (fh) {
        try { await fh.close() } catch { /* ignore */ }
      }
    }
  }

  private async reconcileCodexMiddle(
    fh: fsp.FileHandle,
    session: ParsedSession,
    headEnd: number,
    tailStart: number,
    headLastCum: TokenCountDetail | null,
    headLastTsMs: number | null,
    tailFirstTc: CodexUsageSnapshot | null,
    now: number
  ): Promise<void> {
    if (!tailFirstTc?.cumulativeDetail) return

    const tailFirstBase = tailFirstTc.lastDetail
      ? subtractTokenDetail(tailFirstTc.cumulativeDetail, tailFirstTc.lastDetail)
      : tailFirstTc.cumulativeDetail
    const tailFirstTsMs = tailFirstTc.tsMs ?? session.updatedAt

    // If we did not observe a token_count in Head, only use baseline=0 for non-continuation rollouts
    let baseCum: TokenCountDetail
    if (headLastCum) {
      baseCum = headLastCum
    } else {
      const isContinuationRollout = /_[0-9a-f]{8}-[0-9a-f]{4}-/i.test(path.basename(session.filePath))
      if (isContinuationRollout) return
      baseCum = emptyTokenDetail()
    }

    const totalMiddle = subtractTokenDetail(tailFirstBase, baseCum)
    if (totalMiddle.total <= 0) return

    const midnightMs = getLocalMidnightMs(now)
    const sevenDaysAgoMs = now - SEVEN_DAYS_MS
    const startTs = headLastTsMs ?? Math.min(tailFirstTsMs, sevenDaysAgoMs)

    // Fast path: entire skipped middle falls strictly within today
    if (startTs >= midnightMs) {
      this.insertCodexMiddleTurn(session, 'codex-middle-today', tailFirstTsMs, totalMiddle)
      return
    }

    // Fast path: entire skipped middle falls strictly within [7d, midnight)
    if (startTs >= sevenDaysAgoMs && tailFirstTsMs < midnightMs) {
      this.insertCodexMiddleTurn(session, 'codex-middle-7d', tailFirstTsMs, totalMiddle)
      return
    }

    // Fast path: entire skipped middle is older than 7 days
    if (tailFirstTsMs < sevenDaysAgoMs) {
      this.insertCodexMiddleTurn(session, 'codex-middle-old', tailFirstTsMs, totalMiddle)
      return
    }

    // Straddles 7-day boundary and/or local midnight: use O(log N) binary search
    let cumAt7d = baseCum
    if (startTs < sevenDaysAgoMs && tailFirstTsMs >= sevenDaysAgoMs) {
      const found7d = await findCodexCumulativeBeforeTimestamp(
        fh,
        headEnd,
        tailStart,
        sevenDaysAgoMs,
        this.opts.maxLineBytes,
        this.stats
      )
      if (found7d) {
        cumAt7d = found7d.cum
        const oldDelta = subtractTokenDetail(cumAt7d, baseCum)
        if (oldDelta.total > 0) {
          this.insertCodexMiddleTurn(session, 'codex-middle-old', Math.min(found7d.tsMs, sevenDaysAgoMs - 1), oldDelta)
        }
      }
    }

    let cumAtMidnight = cumAt7d
    if (startTs < midnightMs && tailFirstTsMs >= midnightMs) {
      const foundMid = await findCodexCumulativeBeforeTimestamp(
        fh,
        headEnd,
        tailStart,
        midnightMs,
        this.opts.maxLineBytes,
        this.stats
      )
      if (foundMid) {
        cumAtMidnight = foundMid.cum
        const weekDelta = subtractTokenDetail(cumAtMidnight, cumAt7d)
        if (weekDelta.total > 0) {
          this.insertCodexMiddleTurn(
            session,
            'codex-middle-7d',
            Math.max(sevenDaysAgoMs, Math.min(foundMid.tsMs, midnightMs - 1)),
            weekDelta
          )
        }
      }
    } else if (tailFirstTsMs < midnightMs) {
      const weekDelta = subtractTokenDetail(tailFirstBase, cumAt7d)
      if (weekDelta.total > 0) {
        this.insertCodexMiddleTurn(session, 'codex-middle-7d', tailFirstTsMs, weekDelta)
      }
      return
    }

    const todayDelta = subtractTokenDetail(tailFirstBase, cumAtMidnight)
    if (todayDelta.total > 0) {
      this.insertCodexMiddleTurn(session, 'codex-middle-today', tailFirstTsMs, todayDelta)
    }
  }

  private insertCodexMiddleTurn(
    session: ParsedSession,
    key: string,
    endMs: number,
    detail: TokenCountDetail
  ): void {
    session.turns.set(key, {
      key,
      endMs,
      input: detail.input,
      cacheRead: detail.cacheRead,
      cacheWrite: detail.cacheWrite,
      output: detail.output,
      reasoning: detail.reasoning,
      total: detail.total,
      durationSec: null,
      tps: null
    })
  }

  private async runMiddleScanChunk(task: PendingMiddleScan): Promise<boolean> {
    if (this.sessionsByPath.get(task.filePath) !== task.session || task.pos >= task.endOffset) {
      return true
    }

    const sliceEnd = Math.min(task.endOffset, task.pos + BACKGROUND_MIDDLE_CHUNK_BUDGET_BYTES)
    let fh: fsp.FileHandle | null = null
    try {
      fh = await fsp.open(task.filePath, 'r')
      const res = await streamFileRange(fh, {
        startOffset: task.pos,
        endOffset: sliceEnd,
        maxLineBytes: this.opts.maxLineBytes,
        skipFirstPartialLine: task.skipFirstPartialLine,
        dropIncompleteTail: sliceEnd < task.endOffset,
        onLine: (line) => {
          if (this.stopped || this.sessionsByPath.get(task.filePath) !== task.session) {
            return false
          }
          applyMiddleUsageOnlyLine(task.session, line)
        }
      })
      this.stats.bytesReadTotal += res.bytesRead
      this.stats.oversizeLinesSkipped += res.oversizeLines
      if (this.sessionsByPath.get(task.filePath) !== task.session) {
        return true
      }
      if (res.stillSkipping || res.consumedOffset <= task.pos) {
        // Still inside a single line exceeding chunk budget; advance and keep skipping until newline
        task.pos = sliceEnd
        task.skipFirstPartialLine = true
      } else {
        task.pos = res.consumedOffset
        task.skipFirstPartialLine = false
      }
      return task.pos >= task.endOffset
    } catch {
      return true
    } finally {
      if (fh) {
        try { await fh.close() } catch { /* ignore */ }
      }
    }
  }

  private async runBackfillTick(onChunk?: () => void): Promise<void> {
    if (this.stopped) return
    const started = Date.now()
    let didWork = false
    const now = Date.now()

    let processed = 0
    while (!this.stopped && this.pendingBackfill.length > 0 && processed < 4 && Date.now() - started < 25) {
      const next = this.pendingBackfill.shift()!
      await this.ingestOne(next, false, now)
      processed++
      didWork = true
    }

    if (!this.stopped && this.pendingBackfill.length === 0 && this.pendingMiddleScans.length > 0 && Date.now() - started < 25) {
      const task = this.pendingMiddleScans[0]
      const finished = await this.runMiddleScanChunk(task)
      if (finished) {
        const idx = this.pendingMiddleScans.indexOf(task)
        if (idx !== -1) this.pendingMiddleScans.splice(idx, 1)
      }
      didWork = true
    }

    if (didWork && onChunk && !this.stopped) {
      onChunk()
    }
  }

  private scheduleBackfill(onChunk?: () => void): void {
    if (this.stopped || (this.pendingBackfill.length === 0 && this.pendingMiddleScans.length === 0)) {
      this.backfillTimer = null
      return
    }
    this.backfillTimer = setTimeout(() => {
      this.backfillTimer = null
      if (this.stopped) return
      const run = this.runBackfillTick(onChunk)
      this.backfillInFlight = run
      void run.finally(() => {
        if (this.backfillInFlight === run) this.backfillInFlight = null
        if (!this.stopped && (this.pendingBackfill.length > 0 || this.pendingMiddleScans.length > 0)) {
          this.scheduleBackfill(onChunk)
        }
      })
    }, 40)
  }
}
