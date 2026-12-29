import path from 'node:path'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { BotNeedsYouReader, focusBotChat } from './bots'
import { emptyGitSnapshot, readGitChangesSummary } from './git-summary'
import type {
  ActiveSessionSnapshot,
  AgentKind,
  CockpitSettings,
  CockpitSnapshot,
  GitChangesSnapshot,
  OtherSessionItem,
  PersonalTodoItem,
  RunState,
  UsageTotalsSnapshot,
  WaitingConfirmationItem,
  WorkspaceSnapshot
} from './protocol'
import { QuotaReader } from './quotas'
import {
  addTurnToDetail,
  cleanHostTitle,
  computeSessionMetrics,
  emptyTokenDetail,
  isGenericSessionTitle,
  normalizeFsPath,
  type ParsedSession,
  TranscriptStore
} from './transcripts'

const TODOS_STORAGE_KEY = 'personalTodos.v1'
const DEFAULT_SETTINGS: CockpitSettings = {
  pollSeconds: 2,
  warnContextPercent: 75,
  compactContextPercent: 88
}

type StoredTodosMap = Record<string, PersonalTodoItem[]>

interface WorkspaceRecord {
  id: string
  name: string
  project: string | null
  path: string
  branch: string | null
  statusState: 'working' | 'permission' | 'done' | 'active' | 'inactive' | null
  lastActivityAt: number | null
}

interface LiveEventWaiting {
  paneKey: string
  workspaceId: string | null
  terminalId: string | null
  title: string | null
  sessionId: string | null
  state: 'blocked' | 'waiting'
  receivedAt: number
}

interface HostLiveAgent {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  stateStartedAt: number
  sessionId?: string | null
  task?: { title: string } | null
}

let activeStop: (() => void) | null = null

export function normalizeAgentKind(raw: string | null | undefined): AgentKind | null {
  const s = (raw || '').trim().toLowerCase()
  if (s === 'claude' || s === 'claude-code') return 'claude'
  if (s === 'codex') return 'codex'
  if (s === 'antigravity' || s === 'agy') return 'antigravity'
  return null
}

export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) {
    const raw = (n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2).replace(/\.0+$/, '').replace(/(\.\d)0$/, '$1')
    return `${raw}M`
  }
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`
  return String(Math.round(n))
}

function getLocalMidnightMs(now: number): number {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/**
 * 选出会话第 2 行标题。优先级：用户/宿主起的具体标题 → Orca 历史标题 → 日志首条用户消息
 * → 工作区显示名 → Orca 默认占位名 → 通用称呼。交接说明英文、XML 标签等都在 cleanHostTitle 里清掉。
 */
export function pickSessionTitle(input: {
  hostTitle?: string | null
  historyTitle?: string | null
  parsedTitle?: string | null
  workspaceName?: string | null
  agent: AgentKind | null
  fallback?: string
}): string {
  const host = cleanHostTitle(input.hostTitle)
  const history = cleanHostTitle(input.historyTitle)
  const parsed = cleanHostTitle(input.parsedTitle)
  const specific = [host, history, parsed].find((t) => t && !isGenericSessionTitle(t))
  if (specific) return specific
  const ws = (input.workspaceName || '').trim()
  if (ws) return ws
  const generic = [host, history, parsed].find(Boolean)
  if (generic) return generic
  if (input.fallback) return input.fallback
  return input.agent === 'claude' ? 'Claude 会话' : input.agent === 'codex' ? 'Codex 会话' : 'Antigravity 会话'
}

function mapHostState(raw: HostLiveAgent['state']): RunState {
  if (raw === 'blocked' || raw === 'waiting') return 'waiting'
  if (raw === 'working') return 'working'
  return 'done'
}

export function formatStatusBar(snapshot: CockpitSnapshot): {
  text: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
} {
  const s = snapshot.activeSession
  const g = snapshot.git
  const warnAt = snapshot.settings.warnContextPercent
  const compactAt = snapshot.settings.compactContextPercent

  const gitPart = g.isGitRepo
    ? g.fileCount > 0
      ? `${g.fileCount} 文件 (+${g.totalAdded} -${g.totalDeleted})`
      : '无改动'
    : null

  const waitingCount = snapshot.waitingConfirmations.length
  const waitSuffix = waitingCount > 0 ? ` · ${waitingCount} 待确认` : ''

  if (!s) {
    const text = waitingCount > 0
      ? `${waitingCount} 个任务等你确认`
      : gitPart
        ? `驾驶舱 · ${gitPart}`
        : '驾驶舱 · 待命中'
    return {
      text,
      tone: waitingCount > 0 ? 'accent' : 'neutral',
      tooltip: `今日用量 ${formatCompactTokens(snapshot.usage.today.total)} tokens`
    }
  }

  const tooltipLines = [
    `${s.title} (${s.model || s.agent})`,
    `上下文: ${formatCompactTokens(s.contextUsed)} / ${formatCompactTokens(s.contextMax)} (${s.contextPercent}%)`,
    `速率: 实时 ${s.liveTps} tok/s${s.avgTps ? ` · 均速 ${s.avgTps} tok/s` : ''}`,
    `今日用量: ${formatCompactTokens(snapshot.usage.today.total)} · 近 7 天: ${formatCompactTokens(snapshot.usage.week7d.total)}`
  ]
  if (gitPart) tooltipLines.push(`改动: ${gitPart}`)
  if (waitingCount > 0) tooltipLines.push(`待确认: ${waitingCount} 个其他任务正在等你选择或授权`)

  if (s.contextPercent >= compactAt) {
    return {
      text: `上下文 ${s.contextPercent}% · 即将压缩${waitSuffix}`,
      tone: s.contextPercent >= 94 ? 'danger' : 'warning',
      tooltip: tooltipLines.join('\n')
    }
  }

  if (s.state === 'waiting') {
    return {
      text: `等你回复 · ${s.contextPercent}% ctx${waitSuffix}`,
      tone: 'accent',
      tooltip: tooltipLines.join('\n')
    }
  }

  if (s.state === 'working') {
    const doneSteps = s.aiTodos.filter((t) => t.status === 'done').length
    const stepPart = s.aiTodos.length > 0 ? `${doneSteps}/${s.aiTodos.length} 步 · ` : ''
    const speedPart = s.liveTps > 0 ? `${s.liveTps} tok/s` : '思考中'
    const parts = [`${stepPart}${s.contextPercent}%`, speedPart]
    if (waitingCount > 0) parts.push(`${waitingCount} 待确认`)
    else if (gitPart && g.fileCount > 0) parts.push(`${g.fileCount} 文件`)
    return {
      text: parts.join(' · '),
      tone: s.contextPercent >= warnAt ? 'warning' : waitingCount > 0 ? 'accent' : 'success',
      tooltip: tooltipLines.join('\n')
    }
  }

  const idleParts = [`${s.contextPercent}% ctx`]
  if (waitingCount > 0) idleParts.push(`${waitingCount} 待确认`)
  else if (s.avgTps) idleParts.push(`${s.avgTps} tok/s`)
  if (gitPart && g.fileCount > 0) idleParts.push(`${g.fileCount} 文件 (+${g.totalAdded} -${g.totalDeleted})`)
  return {
    text: idleParts.join(' · '),
    tone: s.contextPercent >= warnAt ? 'warning' : waitingCount > 0 ? 'accent' : 'neutral',
    tooltip: tooltipLines.join('\n')
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const disposables: Disposable[] = []
  const store = new TranscriptStore()
  const quotaReader = new QuotaReader()
  const botReader = new BotNeedsYouReader()

  let settings: CockpitSettings = { ...DEFAULT_SETTINGS }
  let workspacesById = new Map<string, WorkspaceRecord>()
  let workspacesByPath = new Map<string, WorkspaceRecord>()
  let lastWorkspacesAt = 0
  const liveEventWaitingByPane = new Map<string, LiveEventWaiting>()
  let focusedWorkspaceId: string | null = null
  let focusedDisplayName = '当前工作区'
  let focusedBranch: string | null = null
  let pinnedSessionKey: string | null = null
  let cachedGit: GitChangesSnapshot = emptyGitSnapshot(false)
  let lastGitPath: string | null = null
  let lastGitAt = 0
  let todosMap: StoredTodosMap = {}
  let latestSnapshot: CockpitSnapshot | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let stateVersion = 0
  let activePoll: { promise: Promise<CockpitSnapshot>; version: number; forceFull: boolean } | null = null
  let disposed = false

  function todoBucketKey(): string {
    const ws = focusedWorkspaceId ? workspacesById.get(focusedWorkspaceId) : null
    return normalizeFsPath(ws?.path) || focusedWorkspaceId || '__global__'
  }

  async function loadSettings(): Promise<void> {
    try {
      const res = await orca.host.call('settings.get')
      const raw = res.settings || {}
      settings = {
        pollSeconds: clampInt(raw.pollSeconds, 1, 10, DEFAULT_SETTINGS.pollSeconds),
        warnContextPercent: clampInt(raw.warnContextPercent, 50, 95, DEFAULT_SETTINGS.warnContextPercent),
        compactContextPercent: clampInt(raw.compactContextPercent, 60, 98, DEFAULT_SETTINGS.compactContextPercent)
      }
    } catch {
      settings = { ...DEFAULT_SETTINGS }
    }
  }

  async function loadTodos(): Promise<void> {
    try {
      const raw = await orca.storage.get(TODOS_STORAGE_KEY)
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        todosMap = raw as unknown as StoredTodosMap
      }
    } catch {
      todosMap = {}
    }
  }

  async function saveTodos(): Promise<void> {
    try {
      await orca.storage.set(TODOS_STORAGE_KEY, todosMap as unknown as Record<string, never>)
    } catch (err) {
      orca.log(`saveTodos failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async function refreshWorkspaces(): Promise<void> {
    try {
      const res = await orca.host.call('workspace.list', { includeStatus: true })
      workspacesById = new Map()
      workspacesByPath = new Map()
      for (const w of res.workspaces || []) {
        const rec: WorkspaceRecord = {
          id: w.id,
          name: w.name || path.basename(w.path) || w.id,
          project: w.project ?? null,
          path: w.path,
          branch: w.branch ?? null,
          statusState: w.status?.state ?? null,
          lastActivityAt: w.status?.lastActivityAt ?? null
        }
        workspacesById.set(rec.id, rec)
        const np = normalizeFsPath(rec.path)
        if (np) workspacesByPath.set(np, rec)
      }
      lastWorkspacesAt = Date.now()
    } catch {
      // keep previous cache
    }
  }

  async function refreshFocusedContext(): Promise<void> {
    try {
      const ctx = await orca.host.call('workspace.readContext')
      if (ctx) {
        const prevId = focusedWorkspaceId
        focusedWorkspaceId = ctx.workspaceId ?? null
        focusedDisplayName = ctx.displayName || '当前工作区'
        focusedBranch = ctx.branch || null
        if (prevId !== focusedWorkspaceId) {
          pinnedSessionKey = null
        }
      }
    } catch {
      // keep previous context
    }
  }

  async function readHostAgents(): Promise<HostLiveAgent[]> {
    try {
      const res = await orca.host.call('agents.list', focusedWorkspaceId ? { workspaceId: focusedWorkspaceId } : undefined)
      return (res.agents || []) as HostLiveAgent[]
    } catch {
      return []
    }
  }

  async function readHostSessionTitles(): Promise<Map<string, { title: string; workspaceId: string | null; running: boolean }>> {
    const map = new Map<string, { title: string; workspaceId: string | null; running: boolean }>()
    try {
      const res = await orca.host.call('agent.listSessions', { limit: 120 })
      for (const s of res.sessions || []) {
        const kind = normalizeAgentKind(s.agent)
        if (!kind || !s.sessionId) continue
        map.set(`${kind}:${s.sessionId}`, {
          title: s.title || '',
          workspaceId: s.workspaceId ?? null,
          running: Boolean(s.running)
        })
      }
    } catch {
      // optional metadata
    }
    return map
  }

  async function buildSnapshot(forceFull = false): Promise<CockpitSnapshot> {
    const now = Date.now()
    if (forceFull || workspacesById.size === 0 || now - lastWorkspacesAt >= 4000) {
      await refreshWorkspaces()
    }
    await refreshFocusedContext()

    const wsRec = focusedWorkspaceId ? workspacesById.get(focusedWorkspaceId) ?? null : null
    const wsPath = wsRec?.path ?? null
    const wsPathNorm = normalizeFsPath(wsPath)

    const [hostAgents, hostSessionMeta] = await Promise.all([
      readHostAgents(),
      readHostSessionTitles()
    ])
    // Refresh account quotas in background so panel startup never blocks on CLI latency
    const quotas = quotaReader.getSnapshot()
    if (forceFull || quotas.fetchedAt === 0 || now - quotas.fetchedAt >= 3 * 60_000) {
      void quotaReader.refresh(forceFull, now).then(() => {
        if (!disposed && latestSnapshot && !activePoll) {
          latestSnapshot = { ...latestSnapshot, quotas: quotaReader.getSnapshot() }
          orca.panels.post('cockpit.updated', latestSnapshot as unknown as never)
        }
      })
    }

    // Refresh Orca Bot `needs_you` items in background (10s TTL) so bot questions surface promptly
    const botItems = botReader.getSnapshot()
    void botReader.refresh(forceFull, now).then((nextBots) => {
      if (!disposed && latestSnapshot && !activePoll) {
        const prevSig = latestSnapshot.waitingConfirmations
          .filter((w) => w.kind === 'bot')
          .map((w) => `${w.id}:${w.updatedAt}`)
          .join('|')
        const nextSig = nextBots.map((w) => `${w.id}:${w.updatedAt}`).join('|')
        if (prevSig !== nextSig) {
          void pollAndBroadcast(false, true)
        }
      }
    })

    // Refresh Git summary for focused workspace (throttled to 4s unless forced or workspace changed)
    if (forceFull || wsPathNorm !== lastGitPath || now - lastGitAt >= 4000) {
      cachedGit = await readGitChangesSummary(wsPath)
      lastGitPath = wsPathNorm
      lastGitAt = now
    }

    const parsedSessions = await store.refresh(
      forceFull,
      now,
      () => {
        if (!disposed && !activePoll) void pollAndBroadcast(false, true)
      },
      wsPathNorm
    )
    const midnightMs = getLocalMidnightMs(now)
    const sevenDaysAgoMs = now - 7 * 24 * 3600_000

    const today = emptyTokenDetail()
    const week7d = emptyTokenDetail()
    const todayByAgent: Record<AgentKind, number> = { claude: 0, codex: 0, antigravity: 0 }
    const week7dByAgent: Record<AgentKind, number> = { claude: 0, codex: 0, antigravity: 0 }

    const candidates: Array<{
      parsed: ParsedSession
      metrics: ReturnType<typeof computeSessionMetrics>
      hostAgent: HostLiveAgent | null
      title: string
      workspaceId: string | null
      workspaceName: string | null
      matchesFocusedWs: boolean
      effectiveState: RunState
    }> = []

    const hostAgentBySessionId = new Map<string, HostLiveAgent>()
    for (const ha of hostAgents) {
      if (ha.sessionId) hostAgentBySessionId.set(ha.sessionId, ha)
    }

    for (const parsed of parsedSessions) {
      if (parsed.isInternalHelper) continue

      for (const turn of parsed.turns.values()) {
        if (turn.endMs >= sevenDaysAgoMs) {
          addTurnToDetail(week7d, turn)
          week7dByAgent[parsed.agent] += turn.total
          if (turn.endMs >= midnightMs) {
            addTurnToDetail(today, turn)
            todayByAgent[parsed.agent] += turn.total
          }
        }
      }

      if (parsed.isSubagent) continue
      if (parsed.turns.size === 0 && parsed.contextUsed === 0) continue

      const metrics = computeSessionMetrics(parsed, now)
      const meta = hostSessionMeta.get(parsed.key)
      const hostAgent = hostAgentBySessionId.get(parsed.sessionId) ?? null
      const parsedCwdNorm = normalizeFsPath(parsed.cwd)
      const matchedWs =
        (meta?.workspaceId ? workspacesById.get(meta.workspaceId) : null) ||
        (parsedCwdNorm ? workspacesByPath.get(parsedCwdNorm) : null) ||
        null

      const matchesFocusedWs = Boolean(
        hostAgent ||
          (focusedWorkspaceId && meta?.workspaceId === focusedWorkspaceId) ||
          (wsPathNorm && parsedCwdNorm && parsedCwdNorm === wsPathNorm)
      )

      const effectiveState: RunState = hostAgent ? mapHostState(hostAgent.state) : metrics.effectiveState
      const workspaceName = matchedWs?.name ?? (matchesFocusedWs ? focusedDisplayName : parsed.cwd ? path.basename(parsed.cwd) : null)
      const title = pickSessionTitle({
        hostTitle: hostAgent?.title,
        historyTitle: meta?.title,
        parsedTitle: parsed.title,
        workspaceName,
        agent: parsed.agent
      })

      candidates.push({
        parsed,
        metrics,
        hostAgent,
        title,
        workspaceId: matchedWs?.id ?? meta?.workspaceId ?? (matchesFocusedWs ? focusedWorkspaceId : null),
        workspaceName,
        matchesFocusedWs,
        effectiveState
      })
    }

    // Sort candidates: live working/waiting first, then focused workspace, then freshest activity
    const stateRank = (st: RunState): number => (st === 'working' ? 3 : st === 'waiting' ? 2 : 1)
    candidates.sort((a, b) => {
      if (a.matchesFocusedWs !== b.matchesFocusedWs) return a.matchesFocusedWs ? -1 : 1
      const sr = stateRank(b.effectiveState) - stateRank(a.effectiveState)
      if (sr !== 0) return sr
      return b.parsed.updatedAt - a.parsed.updatedAt
    })

    // Pick active session: pinned -> best focused-workspace session -> null (wait: or newest active if workspace unmatched)
    let picked = pinnedSessionKey ? candidates.find((c) => c.parsed.key === pinnedSessionKey) ?? null : null
    if (!picked) {
      picked = candidates.find((c) => c.matchesFocusedWs) ?? candidates[0] ?? null
    }

    let activeSession: ActiveSessionSnapshot | null = null
    if (picked) {
      const inProgress = picked.parsed.aiTodos.find((t) => t.status === 'in_progress')
      const nextPending = picked.parsed.aiTodos.find((t) => t.status === 'pending')
      activeSession = {
        key: picked.parsed.key,
        agent: picked.parsed.agent,
        sessionId: picked.parsed.sessionId,
        title: picked.title,
        model: picked.parsed.model,
        reasoningEffort: picked.parsed.reasoningEffort,
        state: picked.effectiveState,
        workspaceId: picked.workspaceId,
        workspaceName: picked.workspaceName,
        terminalId: picked.hostAgent?.terminalId ?? null,
        cwd: picked.parsed.cwd,
        updatedAt: picked.parsed.updatedAt,
        contextUsed: picked.metrics.contextUsed,
        contextMax: picked.metrics.contextMax,
        contextPercent: picked.metrics.contextPercent,
        contextCacheRead: picked.parsed.contextCacheRead,
        contextUncached: picked.parsed.contextUncached,
        contextEstimatedMax: picked.metrics.contextEstimatedMax,
        cacheHitRate: picked.metrics.cacheHitRate,
        liveTps: picked.metrics.liveTps,
        avgTps: picked.metrics.avgTps,
        lastTurnOutput: picked.metrics.lastTurnOutput,
        sessionUsage: picked.metrics.sessionUsage,
        aiTodos: picked.parsed.aiTodos.slice(0, 20),
        currentStepText: inProgress?.text ?? nextPending?.text ?? picked.hostAgent?.task?.title ?? null
      }
    }

    const otherSessions: OtherSessionItem[] = candidates
      .filter((c) => !activeSession || c.parsed.key !== activeSession.key)
      .sort((a, b) => stateRank(b.effectiveState) - stateRank(a.effectiveState) || b.parsed.updatedAt - a.parsed.updatedAt)
      .slice(0, 12)
      .map((c) => ({
        key: c.parsed.key,
        agent: c.parsed.agent,
        sessionId: c.parsed.sessionId,
        title: c.title,
        workspaceId: c.workspaceId,
        workspaceName: c.workspaceName,
        terminalId: c.hostAgent?.terminalId ?? null,
        state: c.effectiveState,
        contextPercent: c.metrics.contextPercent,
        liveTps: c.metrics.liveTps,
        updatedAt: c.parsed.updatedAt
      }))

    const workspace: WorkspaceSnapshot = {
      id: focusedWorkspaceId,
      name: wsRec?.name || focusedDisplayName,
      project: wsRec?.project ?? null,
      path: wsPath,
      branch: cachedGit.branch || focusedBranch || wsRec?.branch || null
    }

    const usage: UsageTotalsSnapshot = {
      session: activeSession ? activeSession.sessionUsage : emptyTokenDetail(),
      today,
      week7d,
      todayByAgent,
      week7dByAgent
    }

    // Gather other tasks / sessions needing user confirmation or choice
    const waitingConfirmations: WaitingConfirmationItem[] = []
    const seenWaitKeys = new Set<string>()
    const WAIT_RECENT_WINDOW_MS = 6 * 3600_000

    // 0. Orca Bots items with status === 'needs_you'
    for (const botItem of botItems) {
      if (seenWaitKeys.has(botItem.id)) continue
      seenWaitKeys.add(botItem.id)
      waitingConfirmations.push(botItem)
    }

    // 1. Real-time agent.status.changed waiting/blocked events across all workspaces
    for (const ev of liveEventWaitingByPane.values()) {
      if (now - ev.receivedAt > WAIT_RECENT_WINDOW_MS) {
        liveEventWaitingByPane.delete(ev.paneKey)
        continue
      }
      if (activeSession && ((ev.terminalId && ev.terminalId === activeSession.terminalId) || (ev.sessionId && ev.sessionId === activeSession.sessionId))) {
        continue
      }
      const ws = ev.workspaceId ? workspacesById.get(ev.workspaceId) : null
      const dedupeKey = ev.terminalId || ev.sessionId || ev.workspaceId || ev.paneKey
      if (seenWaitKeys.has(dedupeKey)) continue
      seenWaitKeys.add(dedupeKey)
      if (ev.workspaceId) seenWaitKeys.add(`ws:${ev.workspaceId}`)
      waitingConfirmations.push({
        id: `ev-${ev.paneKey}`,
        kind: ev.state === 'blocked' ? 'permission' : 'question',
        agent: null,
        title: pickSessionTitle({ hostTitle: ev.title, workspaceName: ws?.name, agent: null, fallback: '其他任务' }),
        workspaceName: ws ? (ws.project ? `${ws.project} · ${ws.name}` : ws.name) : null,
        workspaceId: ev.workspaceId,
        terminalId: ev.terminalId,
        sessionKey: null,
        reason: ev.state === 'blocked' ? '需要权限审批或操作确认' : '停下来等你选择或回复',
        updatedAt: ev.receivedAt
      })
    }

    // 2. Orca workspace.list status.state === 'permission' across all projects
    for (const ws of workspacesById.values()) {
      if (ws.statusState !== 'permission') continue
      if (seenWaitKeys.has(`ws:${ws.id}`)) continue
      // Skip only if the active session itself is already showing waiting in this same workspace
      if (activeSession && activeSession.workspaceId === ws.id && activeSession.state === 'waiting') continue
      seenWaitKeys.add(`ws:${ws.id}`)
      waitingConfirmations.push({
        id: `ws-${ws.id}`,
        kind: 'permission',
        agent: null,
        title: ws.name,
        workspaceName: ws.project ? `${ws.project} · ${ws.name}` : ws.name,
        workspaceId: ws.id,
        terminalId: null,
        sessionKey: null,
        reason: '工作区有任务正在等待权限或操作确认',
        updatedAt: ws.lastActivityAt ?? now
      })
    }

    // 3. Other recent transcripts paused on AskUserQuestion / ExitPlanMode / request_user_input / ask_question
    for (const c of candidates) {
      if (activeSession && c.parsed.key === activeSession.key) continue
      if (c.effectiveState !== 'waiting') continue
      if (now - c.parsed.updatedAt > WAIT_RECENT_WINDOW_MS) continue
      const dedupeKey = c.hostAgent?.terminalId || c.parsed.sessionId || c.parsed.key
      if (seenWaitKeys.has(dedupeKey)) continue
      seenWaitKeys.add(dedupeKey)
      waitingConfirmations.push({
        id: `tr-${c.parsed.key}`,
        kind: c.parsed.waitingKind ?? 'question',
        agent: c.parsed.agent,
        title: c.title,
        workspaceName: c.workspaceName,
        workspaceId: c.workspaceId,
        terminalId: c.hostAgent?.terminalId ?? null,
        sessionKey: c.parsed.key,
        reason: c.parsed.waitingReason || '等你选择或确认下一步',
        updatedAt: c.parsed.updatedAt
      })
    }

    waitingConfirmations.sort((a, b) => b.updatedAt - a.updatedAt)

    const snapshot: CockpitSnapshot = {
      generatedAt: now,
      workspace,
      activeSession,
      pinnedSessionKey,
      otherSessions,
      waitingConfirmations: waitingConfirmations.slice(0, 8),
      usage,
      quotas,
      git: cachedGit,
      personalTodos: (todosMap[todoBucketKey()] ?? []).slice(0, 50),
      settings
    }

    latestSnapshot = snapshot
    const bar = formatStatusBar(snapshot)
    try {
      await orca.host.call('statusBar.update', {
        id: 'summary',
        text: bar.text,
        tone: bar.tone,
        tooltip: bar.tooltip
      })
    } catch {
      // statusBar.update may not apply in headless/test contexts
    }

    return snapshot
  }

  async function pollAndBroadcast(forceFull = false, fromTimer = false): Promise<CockpitSnapshot> {
    while (activePoll) {
      if (fromTimer) return activePoll.promise
      if (!forceFull && activePoll.version === stateVersion) {
        return activePoll.promise
      }
      await activePoll.promise
    }
    const startVersion = stateVersion
    const promise = (async () => {
      const snap = await buildSnapshot(forceFull)
      orca.panels.post('cockpit.updated', snap as unknown as never)
      return snap
    })()
    activePoll = { promise, version: startVersion, forceFull }
    try {
      return await promise
    } finally {
      if (activePoll?.promise === promise) {
        activePoll = null
      }
    }
  }

  function resetPollTimer(): void {
    if (timer) clearInterval(timer)
    timer = setInterval(() => {
      void pollAndBroadcast(false, true)
    }, settings.pollSeconds * 1000)
  }

  await Promise.all([loadSettings(), loadTodos(), refreshWorkspaces(), refreshFocusedContext()])

  disposables.push(
    orca.panels.handle('cockpit.get', async () => {
      return (await pollAndBroadcast(false)) as unknown as never
    }),
    orca.panels.handle('cockpit.refresh', async () => {
      return (await pollAndBroadcast(true)) as unknown as never
    }),
    orca.panels.handle('cockpit.selectSession', async (input) => {
      const rec = (input && typeof input === 'object' ? input : {}) as { key?: unknown }
      pinnedSessionKey = typeof rec.key === 'string' && rec.key.trim() ? rec.key.trim() : null
      stateVersion++
      return (await pollAndBroadcast(false)) as unknown as never
    }),
    orca.panels.handle('cockpit.focusSession', async (input) => {
      const rec = (input && typeof input === 'object' ? input : {}) as {
        terminalId?: unknown
        workspaceId?: unknown
        key?: unknown
        botId?: unknown
        botChatId?: unknown
      }
      if (typeof rec.key === 'string' && rec.key.trim()) {
        pinnedSessionKey = rec.key.trim()
      }
      stateVersion++
      try {
        if (typeof rec.botId === 'string' && rec.botId) {
          const opened = await focusBotChat(
            rec.botId,
            typeof rec.botChatId === 'string' && rec.botChatId ? rec.botChatId : null
          )
          if (!opened && typeof rec.workspaceId === 'string' && rec.workspaceId) {
            await orca.host.call('workspace.open', { workspaceId: rec.workspaceId })
          }
        } else if (typeof rec.terminalId === 'string' && rec.terminalId) {
          await orca.host.call('terminal.focus', { terminalId: rec.terminalId })
        } else if (typeof rec.workspaceId === 'string' && rec.workspaceId) {
          await orca.host.call('workspace.open', { workspaceId: rec.workspaceId })
        }
      } catch {
        // ignore focus error
      }
      return (await pollAndBroadcast(false)) as unknown as never
    }),
    orca.panels.handle('cockpit.openFile', async (input) => {
      const rec = (input && typeof input === 'object' ? input : {}) as { path?: unknown }
      const filePath = typeof rec.path === 'string' ? rec.path.trim() : ''
      if (filePath && focusedWorkspaceId) {
        try {
          await orca.host.call('editor.open', { workspaceId: focusedWorkspaceId, path: filePath })
          return { opened: true }
        } catch {
          return { opened: false }
        }
      }
      return { opened: false }
    }),
    orca.panels.handle('cockpit.todoAdd', async (input) => {
      const rec = (input && typeof input === 'object' ? input : {}) as { text?: unknown }
      const text = typeof rec.text === 'string' ? rec.text.trim() : ''
      if (text) {
        const key = todoBucketKey()
        const list = todosMap[key] ? [...todosMap[key]] : []
        list.unshift({
          id: `pt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          text: text.slice(0, 140),
          done: false,
          createdAt: Date.now()
        })
        todosMap[key] = list.slice(0, 50)
        await saveTodos()
        stateVersion++
      }
      return (await pollAndBroadcast(false)) as unknown as never
    }),
    orca.panels.handle('cockpit.todoToggle', async (input) => {
      const rec = (input && typeof input === 'object' ? input : {}) as { id?: unknown }
      const id = typeof rec.id === 'string' ? rec.id : ''
      const key = todoBucketKey()
      if (id && todosMap[key]) {
        todosMap[key] = todosMap[key].map((item) => (item.id === id ? { ...item, done: !item.done } : item))
        await saveTodos()
        stateVersion++
      }
      return (await pollAndBroadcast(false)) as unknown as never
    }),
    orca.panels.handle('cockpit.todoDelete', async (input) => {
      const rec = (input && typeof input === 'object' ? input : {}) as { id?: unknown }
      const id = typeof rec.id === 'string' ? rec.id : ''
      const key = todoBucketKey()
      if (id && todosMap[key]) {
        todosMap[key] = todosMap[key].filter((item) => item.id !== id)
        await saveTodos()
        stateVersion++
      }
      return (await pollAndBroadcast(false)) as unknown as never
    }),
    orca.panels.handle('cockpit.todoClearDone', async () => {
      const key = todoBucketKey()
      if (todosMap[key]) {
        todosMap[key] = todosMap[key].filter((item) => !item.done)
        await saveTodos()
        stateVersion++
      }
      return (await pollAndBroadcast(false)) as unknown as never
    }),
    orca.commands.register('sessionCockpit.refresh', async () => {
      const snap = await pollAndBroadcast(true)
      return `已刷新驾驶舱（${snap.activeSession ? `${snap.activeSession.contextPercent}% ctx` : '待命中'}）`
    }),
    orca.events.on('workspace.changed', (ev) => {
      if (ev.context) {
        const nextId = ev.context.workspaceId ?? null
        if (nextId !== focusedWorkspaceId) {
          focusedWorkspaceId = nextId
          pinnedSessionKey = null
        }
        focusedDisplayName = ev.context.displayName || focusedDisplayName
        focusedBranch = ev.context.branch || null
      }
      stateVersion++
      void pollAndBroadcast(false)
    }),
    orca.events.on('workspace.created', () => {
      stateVersion++
      void refreshWorkspaces().then(() => pollAndBroadcast(false))
    }),
    orca.events.on('workspace.removed', () => {
      stateVersion++
      void refreshWorkspaces().then(() => pollAndBroadcast(false))
    }),
    orca.events.on('agent.status.changed', (ev) => {
      const wsId = ev.workspaceListId || ev.workspaceId || null
      if (ev.state === 'waiting' || ev.state === 'blocked') {
        liveEventWaitingByPane.set(ev.paneKey, {
          paneKey: ev.paneKey,
          workspaceId: wsId,
          terminalId: ev.terminalId ?? null,
          title: ev.title ?? null,
          sessionId: ev.sessionId ?? null,
          state: ev.state,
          receivedAt: ev.receivedAt || Date.now()
        })
      } else {
        liveEventWaitingByPane.delete(ev.paneKey)
      }
      stateVersion++
      void pollAndBroadcast(false)
    }),
    orca.settings.onDidChange(() => {
      void loadSettings().then(() => {
        stateVersion++
        resetPollTimer()
        return pollAndBroadcast(false)
      })
    })
  )

  resetPollTimer()
  void pollAndBroadcast(true)

  activeStop = () => {
    disposed = true
    store.stop()
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    for (const d of disposables) {
      try { d.dispose() } catch { /* ignore */ }
    }
  }
}

export function deactivate(): void {
  if (activeStop) {
    activeStop()
    activeStop = null
  }
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}
