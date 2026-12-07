import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveContextWindow } from './context-limits'
import type { AgentKind, AiTodoItem, RunState, TokenCountDetail } from './protocol'

const SEVEN_DAYS_MS = 7 * 24 * 3600_000
const DISCOVERY_TTL_MS = 12_000
const MIN_DURATION_SEC = 0.25
const MAX_DURATION_SEC = 600
const MAX_SANE_TPS = 2500
const LIVE_TPS_WINDOW_MS = 12_000
const WORKING_STALE_MS = 90_000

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

export function applyClaudeLines(session: ParsedSession, lines: string[]): void {
  for (const line of lines) {
    if (!line.trim()) continue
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

export function applyCodexLines(session: ParsedSession, lines: string[]): void {
  for (const line of lines) {
    if (!line.trim()) continue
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

export function applyAntigravityLines(session: ParsedSession, lines: string[]): void {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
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
      const isTrailing = i === lines.length - 1 && stepIndex >= session.maxAgStepIndex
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

function walkJsonl(
  root: string,
  agent: AgentKind,
  cutoffMs: number,
  out: DiscoveredTranscript[],
  maxDepth: number,
  depth = 0
): void {
  if (depth > maxDepth) return
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }

  for (const ent of entries) {
    const full = path.join(root, ent.name)
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name === '.git') continue
      walkJsonl(full, agent, cutoffMs, out, maxDepth, depth + 1)
      continue
    }
    if (!ent.isFile()) continue

    if (agent === 'antigravity') {
      if (ent.name !== 'transcript.jsonl') continue
    } else if (!ent.name.endsWith('.jsonl')) {
      continue
    }

    let st: fs.Stats
    try {
      st = fs.statSync(full)
    } catch {
      continue
    }
    if (st.size < 16 || st.mtimeMs < cutoffMs) continue

    let sessionIdHint = ent.name.replace(/\.jsonl$/i, '')
    let isSubagentHint = false
    if (agent === 'antigravity') {
      // .../<convId>/.system_generated/logs/transcript.jsonl
      const parts = full.split(path.sep)
      const sysIdx = parts.lastIndexOf('.system_generated')
      if (sysIdx > 0) sessionIdHint = parts[sysIdx - 1]
      else sessionIdHint = path.basename(path.dirname(full))
    } else if (agent === 'claude') {
      isSubagentHint = full.includes(`${path.sep}subagents${path.sep}`) || ent.name.startsWith('agent-')
    } else if (agent === 'codex') {
      const m = ent.name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)
      if (m) sessionIdHint = m[1]
    }

    out.push({
      agent,
      filePath: full,
      sessionIdHint,
      mtimeMs: st.mtimeMs,
      sizeBytes: st.size,
      isSubagentHint
    })
  }
}

export function discoverRecentTranscripts(
  homeDir = os.homedir(),
  orcaDataDir = process.env.ORCA_USER_DATA_PATH?.trim() || path.join(homeDir, 'Library', 'Application Support', 'orca'),
  now = Date.now()
): DiscoveredTranscript[] {
  const cutoff = now - SEVEN_DAYS_MS
  const found: DiscoveredTranscript[] = []

  const claudeDir = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(homeDir, '.claude')
  walkJsonl(path.join(claudeDir, 'projects'), 'claude', cutoff, found, 4)

  const codexHome = process.env.CODEX_HOME?.trim() || path.join(homeDir, '.codex')
  walkJsonl(path.join(codexHome, 'sessions'), 'codex', cutoff, found, 5)
  walkJsonl(path.join(orcaDataDir, 'codex-runtime-home', 'sessions'), 'codex', cutoff, found, 5)
  walkJsonl(path.join(orcaDataDir, 'codex-accounts'), 'codex', cutoff, found, 6)

  const geminiDir = path.join(homeDir, '.gemini')
  try {
    for (const ent of fs.readdirSync(geminiDir, { withFileTypes: true })) {
      if (ent.isDirectory() && ent.name.startsWith('antigravity')) {
        walkJsonl(path.join(geminiDir, ent.name, 'brain'), 'antigravity', cutoff, found, 4)
      }
    }
  } catch {
    // ignore missing .gemini
  }
  walkJsonl(path.join(orcaDataDir, 'antigravity-chat'), 'antigravity', cutoff, found, 5)
  walkJsonl(path.join(orcaDataDir, 'antigravity-accounts'), 'antigravity', cutoff, found, 6)

  found.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return found
}

function ingestFileIncrementally(session: ParsedSession, file: DiscoveredTranscript): void {
  if (file.sizeBytes < session.byteOffset) {
    // File truncated/rewritten: reset cleanly
    const fresh = createParsedSession(file)
    Object.assign(session, fresh)
  }
  session.mtimeMs = file.mtimeMs
  session.sizeBytes = file.sizeBytes

  const delta = file.sizeBytes - session.byteOffset
  if (delta <= 0) return

  let fd: number | null = null
  try {
    fd = fs.openSync(file.filePath, 'r')
    const chunkSize = 256 * 1024
    const buf = Buffer.allocUnsafe(Math.min(delta, chunkSize))
    let pos = session.byteOffset
    const end = file.sizeBytes

    while (pos < end) {
      const toRead = Math.min(buf.length, end - pos)
      const bytesRead = fs.readSync(fd, buf, 0, toRead, pos)
      if (bytesRead <= 0) break
      pos += bytesRead
      const chunkText = session.lineCarry + buf.subarray(0, bytesRead).toString('utf8')
      const parts = chunkText.split(/\r?\n/)
      session.lineCarry = parts.pop() ?? ''
      if (parts.length > 0) {
        applyLinesForAgent(session, parts)
      }
    }
    session.byteOffset = pos
    // Flush trailing complete JSON line even without final newline
    if (session.lineCarry.trim().startsWith('{') && session.lineCarry.trim().endsWith('}')) {
      applyLinesForAgent(session, [session.lineCarry])
      session.lineCarry = ''
    }
  } catch {
    // Ignore transient file read errors while an agent is rotating a log
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function applyLinesForAgent(session: ParsedSession, lines: string[]): void {
  if (session.agent === 'claude') applyClaudeLines(session, lines)
  else if (session.agent === 'codex') applyCodexLines(session, lines)
  else applyAntigravityLines(session, lines)
}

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

export class TranscriptStore {
  private sessionsByPath = new Map<string, ParsedSession>()
  private lastDiscoveryAt = 0
  private discovered: DiscoveredTranscript[] = []
  private pendingBackfill: DiscoveredTranscript[] = []
  private backfillTimer: ReturnType<typeof setTimeout> | null = null

  private readonly homeDir: string
  private readonly orcaDataDir: string

  constructor(
    homeDir = os.homedir(),
    orcaDataDir = process.env.ORCA_USER_DATA_PATH?.trim() ||
      path.join(os.homedir(), 'Library', 'Application Support', 'orca')
  ) {
    this.homeDir = homeDir
    this.orcaDataDir = orcaDataDir
  }

  stop(): void {
    if (this.backfillTimer) {
      clearTimeout(this.backfillTimer)
      this.backfillTimer = null
    }
    this.pendingBackfill = []
  }

  refresh(forceDiscovery = false, now = Date.now(), onBackfillChunk?: () => void): ParsedSession[] {
    if (forceDiscovery || now - this.lastDiscoveryAt >= DISCOVERY_TTL_MS) {
      this.discovered = discoverRecentTranscripts(this.homeDir, this.orcaDataDir, now)
      this.lastDiscoveryAt = now
      const validPaths = new Set(this.discovered.map((f) => f.filePath))
      for (const p of this.sessionsByPath.keys()) {
        if (!validPaths.has(p)) this.sessionsByPath.delete(p)
      }
      // Hot pass: ingest newest 12 files (<= 6 MB budget) immediately for instant startup
      const hotCutoff = now - 6 * 3600_000
      let syncBytes = 0
      const deferred: DiscoveredTranscript[] = []
      for (let i = 0; i < this.discovered.length; i++) {
        const file = this.discovered[i]
        const existing = this.sessionsByPath.get(file.filePath)
        const isUnchanged = existing && existing.mtimeMs === file.mtimeMs && existing.sizeBytes === file.sizeBytes
        if (isUnchanged) continue
        const delta = existing ? Math.max(0, file.sizeBytes - existing.byteOffset) : file.sizeBytes
        const isHot = i < 10 || (file.mtimeMs >= hotCutoff && i < 20)
        if (isHot && (i < 4 || syncBytes + delta <= 6 * 1024 * 1024)) {
          this.ingestOne(file)
          syncBytes += delta
        } else {
          deferred.push(file)
        }
      }
      this.pendingBackfill = deferred
      if (deferred.length > 0 && !this.backfillTimer) {
        this.scheduleBackfill(onBackfillChunk)
      }
    } else {
      // Live poll: re-stat hottest 15 files so active tokens land within 2s
      for (let i = 0; i < Math.min(15, this.discovered.length); i++) {
        const item = this.discovered[i]
        try {
          const st = fs.statSync(item.filePath)
          if (st.mtimeMs !== item.mtimeMs || st.size !== item.sizeBytes) {
            item.mtimeMs = st.mtimeMs
            item.sizeBytes = st.size
            this.ingestOne(item)
          }
        } catch {
          // ignore removed file
        }
      }
    }

    return Array.from(this.sessionsByPath.values())
  }

  private ingestOne(file: DiscoveredTranscript): void {
    let session = this.sessionsByPath.get(file.filePath)
    if (!session) {
      session = createParsedSession(file)
      this.sessionsByPath.set(file.filePath, session)
      ingestFileIncrementally(session, file)
    } else if (file.mtimeMs !== session.mtimeMs || file.sizeBytes !== session.sizeBytes) {
      ingestFileIncrementally(session, file)
    }
  }

  private scheduleBackfill(onChunk?: () => void): void {
    if (this.pendingBackfill.length === 0) {
      this.backfillTimer = null
      return
    }
    this.backfillTimer = setTimeout(() => {
      this.backfillTimer = null
      const started = Date.now()
      let processed = 0
      while (this.pendingBackfill.length > 0 && processed < 8 && Date.now() - started < 35) {
        const next = this.pendingBackfill.shift()!
        this.ingestOne(next)
        processed++
      }
      if (onChunk && processed > 0) onChunk()
      if (this.pendingBackfill.length > 0) {
        this.scheduleBackfill(onChunk)
      }
    }, 40)
  }
}
