import type {} from 'orca/frame'
import type {
  AgentKind,
  CockpitSnapshot,
  ProviderQuotaSnapshot,
  QuotaWindowSnapshot,
  TokenCountDetail
} from '../protocol'

let snapshot: CockpitSnapshot | null = null
let selectedQuotaProvider: AgentKind | null = null
let drawerOpen = false
let refreshing = false
let draftTodo = ''
let toastTimer: ReturnType<typeof setTimeout> | null = null

const REFRESH_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>`

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function fmtTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2).replace(/\.0+$/, '')}B`
  if (n >= 1_000_000) {
    const raw = (n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2).replace(/\.0+$/, '').replace(/(\.\d)0$/, '$1')
    return `${raw}M`
  }
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`
  return String(Math.round(n))
}

function fmtAgentName(agent: AgentKind): string {
  if (agent === 'claude') return 'Claude'
  if (agent === 'codex') return 'Codex'
  return 'AGY'
}

function fmtShortModel(model: string | null): string {
  if (!model) return ''
  return model
    .replace(/^claude-/i, '')
    .replace(/^gemini-/i, 'gemini-')
    .replace(/-\d{8}$/, '')
}

function fmtUsageTooltip(d: TokenCountDetail): string {
  return `总计 ${fmtTokens(d.total)}（输入 ${fmtTokens(d.input)} · 缓存 ${fmtTokens(d.cacheRead + d.cacheWrite)} · 输出 ${fmtTokens(d.output + d.reasoning)}）`
}

const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

export function fmtResetTime(w: QuotaWindowSnapshot, now = Date.now()): string {
  if (w.resetsAt && Number.isFinite(w.resetsAt)) {
    const diffMs = w.resetsAt - now
    if (diffMs > 0 && diffMs < 24 * 3600_000) {
      const h = Math.floor(diffMs / 3600_000)
      const m = Math.floor((diffMs % 3600_000) / 60_000)
      return h > 0 ? `${h}h${m}m` : `${m}m`
    }
    if (diffMs >= 24 * 3600_000) {
      const d = new Date(w.resetsAt)
      const hh = String(d.getHours()).padStart(2, '0')
      const mm = String(d.getMinutes()).padStart(2, '0')
      return `${WEEKDAYS_ZH[d.getDay()]}${hh}:${mm}`
    }
  }
  if (w.resetDescription) {
    return w.resetDescription
      .replace(/^Sun\b/i, '周日')
      .replace(/^Mon\b/i, '周一')
      .replace(/^Tue\b/i, '周二')
      .replace(/^Wed\b/i, '周三')
      .replace(/^Thu\b/i, '周四')
      .replace(/^Fri\b/i, '周五')
      .replace(/^Sat\b/i, '周六')
      .replace(/\s+/g, '')
  }
  return ''
}

function showToast(msg: string): void {
  let el = document.getElementById('sc-toast')
  if (!el) {
    el = document.createElement('div')
    el.id = 'sc-toast'
    el.className = 'sc-toast'
    document.body.appendChild(el)
  }
  el.textContent = msg
  el.classList.add('show')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    el?.classList.remove('show')
  }, 1800)
}

function renderSegmentedBar(snap: CockpitSnapshot): string {
  const s = snap.activeSession
  const totalCells = 40
  const warnPct = snap.settings.warnContextPercent
  const compactPct = snap.settings.compactContextPercent
  if (!s || s.contextMax <= 0) {
    return `<div class="sc-seg-wrap"><div class="sc-seg-bar">${Array.from({ length: totalCells }, () => '<span class="sc-seg-cell"></span>').join('')}</div></div>`
  }

  const filledCells = Math.min(totalCells, Math.round((s.contextUsed / s.contextMax) * totalCells))
  const cacheShare = s.contextUsed > 0 ? s.contextCacheRead / s.contextUsed : 0
  const cacheCells = Math.min(filledCells, Math.round(filledCells * cacheShare))
  const isDanger = s.contextPercent >= compactPct

  const cells: string[] = []
  for (let i = 0; i < totalCells; i++) {
    if (i < cacheCells) {
      cells.push(`<span class="sc-seg-cell ${isDanger ? 'danger' : 'cache'}"></span>`)
    } else if (i < filledCells) {
      cells.push(`<span class="sc-seg-cell ${isDanger ? 'danger' : 'fresh'}"></span>`)
    } else {
      cells.push('<span class="sc-seg-cell"></span>')
    }
  }

  return `
    <div class="sc-seg-wrap" title="缓存 ${fmtTokens(s.contextCacheRead)} · 新增/未命中 ${fmtTokens(s.contextUncached)} · 上限 ${fmtTokens(s.contextMax)}">
      <div class="sc-seg-bar">${cells.join('')}</div>
      <span class="sc-tick" style="left:${warnPct}%" title="留意线 ${warnPct}%"></span>
      <span class="sc-tick" style="left:${compactPct}%" title="压缩提醒线 ${compactPct}%"></span>
    </div>
  `
}

function renderQuotaRow(label: string, win: QuotaWindowSnapshot | null): string {
  // 每行 4 格（名称 / 方块条 / 余量 / 重置），由 .sc-quotas 统一网格对齐，两行方块条起止严格一致
  const totalCells = 20
  if (!win) {
    return `
      <div class="sc-q-row">
        <span class="sc-q-name">${esc(label)}</span>
        <div class="sc-q-seg-bar">${Array.from({ length: totalCells }, () => '<span class="sc-q-cell"></span>').join('')}</div>
        <span class="sc-q-val sc-q-empty">暂无</span>
        <span class="sc-q-reset"></span>
      </div>
    `
  }
  const rem = win.remainingPercent
  const filled = Math.min(totalCells, Math.round((rem / 100) * totalCells))
  const tone = rem <= 15 ? 'danger' : rem <= 30 ? 'warn' : 'on'
  const reset = fmtResetTime(win)
  const cells: string[] = []
  for (let i = 0; i < totalCells; i++) {
    cells.push(i < filled ? `<span class="sc-q-cell ${tone}"></span>` : '<span class="sc-q-cell"></span>')
  }
  return `
    <div class="sc-q-row" title="已用 ${win.usedPercent}% · 剩余 ${rem}%${reset ? ` · ${reset} 重置` : ''}">
      <span class="sc-q-name">${esc(label)}</span>
      <div class="sc-q-seg-bar">${cells.join('')}</div>
      <span class="sc-q-val ${tone === 'on' ? '' : tone}">余 ${rem}%</span>
      <span class="sc-q-reset">${esc(reset)}</span>
    </div>
  `
}

function renderQuotasSection(snap: CockpitSnapshot): string {
  const defaultProv: AgentKind = snap.activeSession?.agent ?? 'claude'
  const currentProv: AgentKind = selectedQuotaProvider ?? defaultProv
  const q: ProviderQuotaSnapshot = snap.quotas[currentProv]
  const providers: AgentKind[] = ['claude', 'codex', 'antigravity']

  const sessionDetail = snap.usage.session
  const todayDetail = snap.usage.today
  const weekDetail = snap.usage.week7d

  return `
    <section class="sc-section">
      <div class="sc-sec-head">
        <span class="sc-sec-title">用量与额度</span>
        <div class="sc-mini-tabs" role="tablist">
          ${providers
            .map(
              (p) =>
                `<button type="button" class="sc-mini-tab ${p === currentProv ? 'active' : ''}" data-quota-prov="${p}">${fmtAgentName(p)}</button>`
            )
            .join('')}
        </div>
      </div>

      <div class="sc-usage-grid">
        <div class="sc-usage-col" title="${esc(fmtUsageTooltip(sessionDetail))}">
          <span class="sc-usage-lbl">本会话</span>
          <span class="sc-usage-num">${fmtTokens(sessionDetail.total)}</span>
          <span class="sc-usage-sub">出 ${fmtTokens(sessionDetail.output + sessionDetail.reasoning)}</span>
        </div>
        <div class="sc-usage-col" title="${esc(fmtUsageTooltip(todayDetail))}">
          <span class="sc-usage-lbl">今日</span>
          <span class="sc-usage-num">${fmtTokens(todayDetail.total)}</span>
          <span class="sc-usage-sub">${fmtAgentName(currentProv)} ${fmtTokens(snap.usage.todayByAgent[currentProv])}</span>
        </div>
        <div class="sc-usage-col" title="${esc(fmtUsageTooltip(weekDetail))}">
          <span class="sc-usage-lbl">近 7 天</span>
          <span class="sc-usage-num">${fmtTokens(weekDetail.total)}</span>
          <span class="sc-usage-sub">${fmtAgentName(currentProv)} ${fmtTokens(snap.usage.week7dByAgent[currentProv])}</span>
        </div>
      </div>

      <div class="sc-quotas">
        ${
          q.status === 'ok'
            ? `${renderQuotaRow('5h 额度', q.session5h)}${renderQuotaRow('7d 额度', q.weekly7d)}`
            : `<div class="sc-q-empty">${fmtAgentName(currentProv)} 当前未返回账号额度快照（点击右上刷新重试）</div>`
        }
      </div>
    </section>
  `
}

const WAIT_KIND_LABEL: Record<CockpitSnapshot['waitingConfirmations'][number]['kind'], string> = {
  bot: 'Bot',
  permission: '权限',
  plan: '方案',
  question: '选择'
}

function renderWaitingSection(snap: CockpitSnapshot, position: 'top' | 'bottom'): string {
  const items = snap.waitingConfirmations || []
  if (position === 'top') {
    if (items.length === 0) return ''
    // 单层暖橘底：标签行（类型 · 来源 · 前往）→ 标题 → 问题摘要（最多两行），条目之间只用发丝线分隔
    return `
      <section class="sc-wait-banner">
        <div class="sc-wait-box">
          <div class="sc-wait-head">其他任务等你确认<span class="sc-wait-count">${items.length}</span></div>
          ${items
            .map((w) => {
              const loc = w.workspaceName && w.workspaceName !== w.title ? w.workspaceName : ''
              return `
                <button
                  type="button"
                  class="sc-wait-item"
                  data-focus-wait="1"
                  data-wait-ws="${esc(w.workspaceId || '')}"
                  data-wait-term="${esc(w.terminalId || '')}"
                  data-wait-key="${esc(w.sessionKey || '')}"
                  data-wait-bot="${esc(w.botId || '')}"
                  data-wait-bot-chat="${esc(w.botChatId || '')}"
                  title="${esc(`${loc ? `${loc} · ` : ''}${w.title}\n${w.reason}`)}"
                >
                  <span class="sc-wait-meta">
                    <span class="sc-wait-tag">${WAIT_KIND_LABEL[w.kind] ?? '选择'}</span>
                    ${loc ? `<span class="sc-wait-loc">${esc(loc)}</span>` : ''}
                  </span>
                  <span class="sc-wait-go">前往 →</span>
                  <span class="sc-wait-title">${esc(w.title)}</span>
                  <span class="sc-wait-reason">${esc(w.reason)}</span>
                </button>
              `
            })
            .join('')}
        </div>
      </section>
    `
  }

  // Quiet bottom indicator when all clear
  if (items.length > 0) return ''
  return `
    <section class="sc-section sc-section-quiet">
      <div class="sc-wait-calm">
        <span class="sc-sec-title">其他任务确认</span>
        <span class="sc-wait-calm-ok"><span class="sc-dot working"></span>全部畅通，无待确认</span>
      </div>
    </section>
  `
}

function splitPath(p: string): { dir: string; base: string } {
  const idx = p.lastIndexOf('/')
  return idx === -1 ? { dir: '', base: p } : { dir: p.slice(0, idx + 1), base: p.slice(idx + 1) }
}

function renderChangesSection(snap: CockpitSnapshot): string {
  const g = snap.git
  const statHtml = !g.isGitRepo
    ? `<span class="sc-sec-stat">非 Git 目录</span>`
    : g.fileCount === 0
      ? `<span class="sc-sec-stat">工作区干净</span>`
      : `<span class="sc-sec-stat">${g.fileCount} 文件<span class="sc-add">+${g.totalAdded}</span><span class="sc-del">-${g.totalDeleted}</span></span>`

  // 只列文件清单（目录淡、文件名清晰，长路径先截目录），不铺代码 Diff
  const filesHtml =
    g.isGitRepo && g.fileCount > 0
      ? `
        <div class="sc-file-list">
          ${g.files
            .slice(0, 12)
            .map((f) => {
              const { dir, base } = splitPath(f.path)
              return `
                <button type="button" class="sc-file-item" data-open-file="${esc(f.path)}" title="在 Orca 中打开 ${esc(f.path)}">
                  <span class="sc-file-code ${esc(f.status)}">${esc(f.status)}</span>
                  <span class="sc-file-path">${dir ? `<span class="sc-file-dir">${esc(dir)}</span>` : ''}<span class="sc-file-base">${esc(base)}</span></span>
                  <span class="sc-file-stat">${
                    f.added === 0 && f.deleted === 0
                      ? '<span class="sc-q-empty">±0</span>'
                      : `${f.added > 0 ? `<span class="sc-add">+${f.added}</span>` : ''}${f.deleted > 0 ? `<span class="sc-del">-${f.deleted}</span>` : ''}`
                  }</span>
                </button>
              `
            })
            .join('')}
          ${g.files.length > 12 || g.truncated ? `<div class="sc-file-more">共 ${g.fileCount} 个改动文件，按改动行数排序</div>` : ''}
        </div>
      `
      : ''

  return `
    <section class="sc-section">
      <div class="sc-sec-head ${filesHtml ? '' : 'solo'}">
        <span class="sc-sec-title">改动</span>
        ${statHtml}
      </div>
      ${filesHtml}
    </section>
  `
}

function renderTodosSection(snap: CockpitSnapshot): string {
  const aiTodos = snap.activeSession?.aiTodos ?? []
  const personalTodos = snap.personalTodos
  const aiDone = aiTodos.filter((t) => t.status === 'done').length
  const personalOpen = personalTodos.filter((t) => !t.done).length
  const personalDone = personalTodos.length - personalOpen

  // 完全没有待办时右侧不放任何字，只留下面一条干净的输入框
  const countLabel =
    aiTodos.length > 0
      ? `AI ${aiDone}/${aiTodos.length}${personalOpen > 0 ? ` · 个人 ${personalOpen}` : ''}`
      : personalOpen > 0
        ? `${personalOpen} 项待办`
        : personalDone > 0
          ? '已全部完成'
          : ''

  return `
    <section class="sc-section">
      <div class="sc-sec-head">
        <span class="sc-sec-title">待办</span>
        <div class="sc-actions">
          ${countLabel ? `<span class="sc-sec-stat">${esc(countLabel)}</span>` : ''}
          ${personalDone > 0 ? `<button type="button" class="sc-link-btn" data-action="clear-done">清已完成</button>` : ''}
        </div>
      </div>

      ${
        aiTodos.length > 0
          ? `
            <div class="sc-group-cap"><span>AI 当前步骤（自动同步）</span></div>
            <div class="sc-todo-list">
              ${aiTodos
                .map((item) => {
                  const cls = item.status === 'done' ? 'done' : item.status === 'in_progress' ? 'running' : ''
                  const glyph = item.status === 'done' ? '✓' : item.status === 'in_progress' ? '●' : ''
                  return `
                    <div class="sc-todo-row ${cls}">
                      <span class="sc-todo-check" aria-hidden="true">${glyph}</span>
                      <span class="sc-todo-txt">${esc(item.text)}</span>
                    </div>
                  `
                })
                .join('')}
            </div>
          `
          : ''
      }

      ${
        personalTodos.length > 0
          ? `
            ${aiTodos.length > 0 ? `<div class="sc-group-cap"><span>我的工作区待办</span></div>` : ''}
            <div class="sc-todo-list">
              ${personalTodos
                .map(
                  (item) => `
                    <div class="sc-todo-row ${item.done ? 'done' : ''}">
                      <button type="button" class="sc-todo-check" data-todo-toggle="${esc(item.id)}" aria-label="切换完成">${item.done ? '✓' : ''}</button>
                      <span class="sc-todo-txt" data-todo-toggle="${esc(item.id)}">${esc(item.text)}</span>
                      <button type="button" class="sc-todo-del" data-todo-del="${esc(item.id)}" title="删除">×</button>
                    </div>
                  `
                )
                .join('')}
            </div>
          `
          : ''
      }

      <form class="sc-todo-form" id="sc-todo-form">
        <input
          id="sc-todo-input"
          class="sc-todo-input"
          type="text"
          maxlength="140"
          placeholder="＋ 记一条本工作区待办，回车保存"
          value="${esc(draftTodo)}"
        />
      </form>
    </section>
  `
}

function renderDrawer(snap: CockpitSnapshot): string {
  if (!drawerOpen) return ''
  return `
    <div class="sc-drawer">
      <div class="sc-drawer-head">
        <span>切换查看其他会话</span>
        ${snap.pinnedSessionKey ? `<button type="button" class="sc-link-btn" data-action="unpin">回到当前工作区</button>` : ''}
      </div>
      ${
        snap.otherSessions.length === 0
          ? `<div class="sc-q-empty">最近没有其他活跃会话</div>`
          : snap.otherSessions
              .map(
                (item) => `
                  <button type="button" class="sc-sess-item" data-pick-session="${esc(item.key)}" data-term="${esc(item.terminalId || '')}" data-ws="${esc(item.workspaceId || '')}">
                    <span class="sc-ident">
                      <span class="sc-dot ${item.state}"></span>
                      <span class="sc-session-title">${esc(item.title)}</span>
                    </span>
                    <span class="sc-sess-meta">${fmtAgentName(item.agent)} · ${item.contextPercent}%${item.liveTps > 0 ? ` · ${item.liveTps}/s` : ''}</span>
                  </button>
                `
              )
              .join('')
      }
    </div>
  `
}

function render(): void {
  if (typeof document === 'undefined') return
  const root = document.getElementById('app')
  if (!root) return

  // Preserve todo input focus/draft across 2s background refreshes
  const existingInput = document.getElementById('sc-todo-input') as HTMLInputElement | null
  const hadInputFocus = existingInput !== null && document.activeElement === existingInput
  if (existingInput) draftTodo = existingInput.value
  const selStart = hadInputFocus ? existingInput.selectionStart : null
  const selEnd = hadInputFocus ? existingInput.selectionEnd : null

  if (!snapshot) {
    root.innerHTML = `<div class="sc-empty">正在读取本机会话与工作区状态…</div>`
    return
  }

  const snap = snapshot
  const s = snap.activeSession
  const warnAt = snap.settings.warnContextPercent
  const compactAt = snap.settings.compactContextPercent
  const nearCompact = Boolean(s && s.contextPercent >= compactAt)
  const isWarn = Boolean(s && s.contextPercent >= warnAt)

  const remainingTokens = s ? Math.max(0, s.contextMax - s.contextUsed) : 0
  const toCompactTokens = s ? Math.max(0, Math.round(s.contextMax * (compactAt / 100)) - s.contextUsed) : 0

  let nowHtml = ''
  if (s) {
    if (nearCompact) {
      nowHtml = `
        <div class="sc-now-strip warn">
          <span class="sc-now-text">上下文已达 <b>${s.contextPercent}%</b>，剩约 ${fmtTokens(remainingTokens)}</span>
          <button type="button" class="sc-compact-btn" data-action="copy-compact">复制 /compact</button>
        </div>
      `
    } else if (s.state === 'waiting') {
      nowHtml = `
        <div class="sc-now-strip waiting">
          <span class="sc-now-text"><b>等你回复</b>${s.currentStepText ? ` · ${esc(s.currentStepText)}` : ' · AI 已停下等待确认'}</span>
        </div>
      `
    } else if (s.state === 'working' && s.aiTodos.length > 0 && s.currentStepText) {
      const doneCount = s.aiTodos.filter((t) => t.status === 'done').length
      const stepLabel = `第 ${Math.min(doneCount + 1, s.aiTodos.length)}/${s.aiTodos.length} 步 · `
      nowHtml = `
        <div class="sc-now-strip">
          <span class="sc-now-text">${esc(stepLabel)}${esc(s.currentStepText)}</span>
        </div>
      `
    }
  }

  const proseLeft = !s
    ? '当前工作区暂无活跃对话记录'
    : nearCompact
      ? `建议尽快整理上下文，以免触发自动压缩`
      : toCompactTokens > 0
        ? `还能写约 ${fmtTokens(remainingTokens)}，距 ${compactAt}% 提醒线余 ${fmtTokens(toCompactTokens)}`
        : `还能写约 ${fmtTokens(remainingTokens)}`

  root.innerHTML = `
    <header class="sc-top">
      <div class="sc-ident">
        <span class="sc-dot ${s ? s.state : 'done'}"></span>
        <span class="sc-agent-label">${s ? fmtAgentName(s.agent) : '驾驶舱'}</span>
        ${s?.model ? `<span class="sc-model-tag">${esc(fmtShortModel(s.model))}</span>` : ''}
      </div>
      <div class="sc-actions">
        ${
          snap.otherSessions.length > 0 || snap.pinnedSessionKey
            ? `<button type="button" class="sc-link-btn ${drawerOpen || snap.pinnedSessionKey ? 'active' : ''}" data-action="toggle-drawer">${snap.pinnedSessionKey ? '已固定 ▾' : `会话 · ${snap.otherSessions.length + (s ? 1 : 0)} ▾`}</button>`
            : ''
        }
        <button type="button" class="sc-icon-btn ${refreshing ? 'spinning' : ''}" data-action="refresh" title="立即刷新">${REFRESH_SVG}</button>
      </div>
    </header>

    <div class="sc-session-sub">
      <span class="sc-session-title" title="${esc(s?.title || snap.workspace.name)}">${esc(s?.title || snap.workspace.name)}</span>
      ${snap.workspace.branch ? `<span class="sc-branch">${esc(snap.workspace.branch)}</span>` : ''}
    </div>

    ${renderDrawer(snap)}
    ${nowHtml}

    <section class="sc-hero">
      <div class="sc-hero-row">
        <div class="sc-ctx-left">
          <div class="sc-pct ${isWarn ? 'warn' : ''}">${s ? s.contextPercent : '—'}<span class="sc-pct-unit">${s ? '%' : ''}</span></div>
          <div class="sc-ctx-frac">${s ? `${fmtTokens(s.contextUsed)} / ${fmtTokens(s.contextMax)}` : '等待对话'}</div>
        </div>
        <div class="sc-tps-right">
          <div class="sc-tps-val ${s && s.liveTps > 0 ? 'live' : ''}">${s ? s.liveTps.toFixed(s.liveTps >= 100 ? 0 : 1) : '0'}<span class="sc-tps-unit">tok/s</span></div>
          <div class="sc-tps-sub">${s?.avgTps ? `均 ${s.avgTps}` : '均 —'}${s?.cacheHitRate !== null && s?.cacheHitRate !== undefined ? ` · 缓存 ${s.cacheHitRate}%` : ''}</div>
        </div>
      </div>

      ${renderSegmentedBar(snap)}

      <div class="sc-prose">
        <span>${esc(proseLeft)}</span>
        ${
          s
            ? `<span class="sc-prose-legend"><span><i class="sc-swatch" style="background:var(--sc-cache)"></i>缓存</span><span><i class="sc-swatch" style="background:var(--sc-accent)"></i>新增</span></span>`
            : ''
        }
      </div>
    </section>

    ${renderWaitingSection(snap, 'top')}
    ${renderQuotasSection(snap)}
    ${renderChangesSection(snap)}
    ${renderTodosSection(snap)}
    ${renderWaitingSection(snap, 'bottom')}
  `

  bindEvents(root)

  if (hadInputFocus) {
    const nextInput = document.getElementById('sc-todo-input') as HTMLInputElement | null
    if (nextInput) {
      nextInput.focus()
      if (selStart !== null && selEnd !== null) {
        nextInput.setSelectionRange(selStart, selEnd)
      }
    }
  }
}

function bindEvents(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>('[data-focus-wait]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const workspaceId = btn.dataset.waitWs || ''
      const terminalId = btn.dataset.waitTerm || ''
      const key = btn.dataset.waitKey || ''
      const botId = btn.dataset.waitBot || ''
      const botChatId = btn.dataset.waitBotChat || ''
      void window.orca.plugin
        .request('cockpit.focusSession', { workspaceId, terminalId, key, botId, botChatId })
        .then((res) => {
          snapshot = res as unknown as CockpitSnapshot
          selectedQuotaProvider = null
          render()
        })
    })
  })

  root.querySelectorAll<HTMLElement>('[data-quota-prov]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.quotaProv as AgentKind
      if (p === 'claude' || p === 'codex' || p === 'antigravity') {
        selectedQuotaProvider = p
        render()
      }
    })
  })

  root.querySelector('[data-action="toggle-drawer"]')?.addEventListener('click', () => {
    drawerOpen = !drawerOpen
    render()
  })

  root.querySelector('[data-action="refresh"]')?.addEventListener('click', () => {
    if (refreshing) return
    refreshing = true
    render()
    void window.orca.plugin
      .request('cockpit.refresh')
      .then((res) => {
        snapshot = res as unknown as CockpitSnapshot
      })
      .finally(() => {
        refreshing = false
        render()
      })
  })

  root.querySelector('[data-action="unpin"]')?.addEventListener('click', () => {
    drawerOpen = false
    void window.orca.plugin.request('cockpit.selectSession', { key: '' }).then((res) => {
      snapshot = res as unknown as CockpitSnapshot
      selectedQuotaProvider = null
      render()
    })
  })

  root.querySelector('[data-action="copy-compact"]')?.addEventListener('click', () => {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText('/compact')
        .then(() => showToast('已复制 /compact，直接粘贴到对话即可'))
        .catch(() => showToast('请在对话中直接输入 /compact'))
    } else {
      showToast('请在对话中直接输入 /compact')
    }
  })

  root.querySelectorAll<HTMLElement>('[data-pick-session]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.pickSession || ''
      drawerOpen = false
      selectedQuotaProvider = null
      void window.orca.plugin.request('cockpit.selectSession', { key }).then((res) => {
        snapshot = res as unknown as CockpitSnapshot
        render()
      })
    })
  })

  root.querySelectorAll<HTMLElement>('[data-open-file]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const filePath = btn.dataset.openFile || ''
      if (!filePath) return
      void window.orca.plugin.request('cockpit.openFile', { path: filePath }).then((res) => {
        const ok = Boolean((res as { opened?: boolean } | null)?.opened)
        if (!ok) showToast(`未能打开 ${filePath}`)
      })
    })
  })

  root.querySelectorAll<HTMLElement>('[data-todo-toggle]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.dataset.todoToggle || ''
      if (!id) return
      void window.orca.plugin.request('cockpit.todoToggle', { id }).then((res) => {
        snapshot = res as unknown as CockpitSnapshot
        render()
      })
    })
  })

  root.querySelectorAll<HTMLElement>('[data-todo-del]').forEach((el) => {
    el.addEventListener('click', (ev) => {
      ev.stopPropagation()
      const id = el.dataset.todoDel || ''
      if (!id) return
      void window.orca.plugin.request('cockpit.todoDelete', { id }).then((res) => {
        snapshot = res as unknown as CockpitSnapshot
        render()
      })
    })
  })

  root.querySelector('[data-action="clear-done"]')?.addEventListener('click', () => {
    void window.orca.plugin.request('cockpit.todoClearDone').then((res) => {
      snapshot = res as unknown as CockpitSnapshot
      render()
    })
  })

  const form = root.querySelector<HTMLFormElement>('#sc-todo-form')
  const input = root.querySelector<HTMLInputElement>('#sc-todo-input')
  if (input) {
    input.addEventListener('input', () => {
      draftTodo = input.value
    })
  }
  if (form && input) {
    form.addEventListener('submit', (ev) => {
      ev.preventDefault()
      const text = input.value.trim()
      if (!text) return
      draftTodo = ''
      input.value = ''
      void window.orca.plugin.request('cockpit.todoAdd', { text }).then((res) => {
        snapshot = res as unknown as CockpitSnapshot
        render()
      })
    })
  }
}

function init(): void {
  render()
  if (typeof window === 'undefined' || !window.orca) return

  window.orca.on('theme', () => {
    render()
  })

  window.orca.plugin.on('cockpit.updated', (next) => {
    if (next && typeof next === 'object') {
      snapshot = next as unknown as CockpitSnapshot
      render()
    }
  })

  let retries = 0
  const loadInitial = (): void => {
    void window.orca.plugin
      .request('cockpit.get')
      .then((snap) => {
        snapshot = snap as unknown as CockpitSnapshot
        render()
      })
      .catch((err) => {
        if (!snapshot && retries < 3) {
          retries++
          setTimeout(loadInitial, 800)
          return
        }
        const root = document.getElementById('app')
        if (root && !snapshot) {
          root.innerHTML = `<div class="sc-empty">初始化失败：${esc(err instanceof Error ? err.message : String(err))}</div>`
        }
      })
  }
  loadInitial()
}

init()
