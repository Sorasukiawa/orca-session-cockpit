export type AgentKind = 'claude' | 'codex' | 'antigravity'
export type RunState = 'working' | 'waiting' | 'done'

export interface TokenCountDetail {
  total: number
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  reasoning: number
}

export interface AiTodoItem {
  id: string
  text: string
  status: 'pending' | 'in_progress' | 'done'
}

export interface PersonalTodoItem {
  id: string
  text: string
  done: boolean
  createdAt: number
}

export interface ActiveSessionSnapshot {
  key: string
  agent: AgentKind
  sessionId: string
  title: string
  model: string | null
  reasoningEffort: string | null
  state: RunState
  workspaceId: string | null
  workspaceName: string | null
  terminalId: string | null
  cwd: string | null
  updatedAt: number
  /** Current prompt context fill from latest turn */
  contextUsed: number
  contextMax: number
  contextPercent: number
  contextCacheRead: number
  contextUncached: number
  contextEstimatedMax: boolean
  cacheHitRate: number | null
  /** Live generation speed */
  liveTps: number
  avgTps: number | null
  lastTurnOutput: number
  /** Cumulative tokens for this session */
  sessionUsage: TokenCountDetail
  /** Parsed AI task steps from transcript */
  aiTodos: AiTodoItem[]
  currentStepText: string | null
}

export interface OtherSessionItem {
  key: string
  agent: AgentKind
  sessionId: string
  title: string
  workspaceId: string | null
  workspaceName: string | null
  terminalId: string | null
  state: RunState
  contextPercent: number
  liveTps: number
  updatedAt: number
}

export interface QuotaWindowSnapshot {
  usedPercent: number
  remainingPercent: number
  resetsAt: number | null
  resetDescription: string | null
}

export interface ProviderQuotaSnapshot {
  provider: AgentKind
  status: 'ok' | 'unavailable' | 'error'
  planType: string | null
  session5h: QuotaWindowSnapshot | null
  weekly7d: QuotaWindowSnapshot | null
  updatedAt: number
}

export interface QuotasBundle {
  claude: ProviderQuotaSnapshot
  codex: ProviderQuotaSnapshot
  antigravity: ProviderQuotaSnapshot
  fetchedAt: number
  error: string | null
}

export interface UsageTotalsSnapshot {
  session: TokenCountDetail
  today: TokenCountDetail
  week7d: TokenCountDetail
  todayByAgent: Record<AgentKind, number>
  week7dByAgent: Record<AgentKind, number>
}

export interface ChangedFileStat {
  path: string
  status: string
  added: number
  deleted: number
  staged: boolean
  untracked: boolean
}

export interface GitChangesSnapshot {
  isGitRepo: boolean
  branch: string | null
  fileCount: number
  totalAdded: number
  totalDeleted: number
  stagedCount: number
  files: ChangedFileStat[]
  truncated: boolean
  error: string | null
}

export interface WorkspaceSnapshot {
  id: string | null
  name: string
  project: string | null
  path: string | null
  branch: string | null
}

export interface CockpitSettings {
  pollSeconds: number
  warnContextPercent: number
  compactContextPercent: number
}

export interface WaitingConfirmationItem {
  id: string
  kind: 'permission' | 'question' | 'plan' | 'bot'
  agent: AgentKind | null
  title: string
  workspaceName: string | null
  workspaceId: string | null
  terminalId: string | null
  sessionKey: string | null
  botId?: string | null
  botChatId?: string | null
  reason: string
  updatedAt: number
}

export interface CockpitSnapshot {
  generatedAt: number
  workspace: WorkspaceSnapshot
  activeSession: ActiveSessionSnapshot | null
  pinnedSessionKey: string | null
  otherSessions: OtherSessionItem[]
  waitingConfirmations: WaitingConfirmationItem[]
  usage: UsageTotalsSnapshot
  quotas: QuotasBundle
  git: GitChangesSnapshot
  personalTodos: PersonalTodoItem[]
  settings: CockpitSettings
}
