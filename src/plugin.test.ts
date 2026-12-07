import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { parseBotList, parseBotNeedsYouItems } from './bots'
import { resolveContextWindow } from './context-limits'
import { parseNumstat, parsePorcelainZ } from './git-summary'
import { fmtResetTime, fmtTokens } from './panel/app'
import { parseAccountListQuotas } from './quotas'
import {
  applyAntigravityLines,
  applyClaudeLines,
  applyCodexLines,
  cleanHostTitle,
  computeSessionMetrics,
  createParsedSession,
  extractUserTitle,
  TranscriptStore
} from './transcripts'
import * as workerMod from './worker'

describe('session-cockpit core logic', () => {
  test('resolves context windows accurately across Claude, Codex, and Antigravity', () => {
    assert.equal(resolveContextWindow('claude', 'claude-opus-5-5', null, 260_000).maxTokens, 1_000_000)
    assert.equal(resolveContextWindow('claude', 'claude-3-5-sonnet-20241022', null, 50_000).maxTokens, 200_000)
    assert.equal(resolveContextWindow('codex', 'gpt-6.2-astra', 828_400, 105_000).maxTokens, 828_400)
    assert.equal(resolveContextWindow('antigravity', 'gemini-4-neon-xhigh', null, 212_000).maxTokens, 1_000_000)
  })

  test('parses Claude context fill, TPS, and TodoWrite steps', () => {
    const sess = createParsedSession({
      agent: 'claude',
      filePath: '/tmp/claude.jsonl',
      sessionIdHint: 'c1',
      mtimeMs: Date.now(),
      sizeBytes: 100,
      isSubagentHint: false
    })
    const t0 = new Date(Date.now() - 4000).toISOString()
    const t1 = new Date(Date.now() - 2000).toISOString()
    applyClaudeLines(sess, [
      JSON.stringify({ type: 'user', timestamp: t0, cwd: '/repo', message: { content: '优化驾驶舱' } }),
      JSON.stringify({
        type: 'assistant',
        timestamp: t1,
        message: {
          id: 'msg-1',
          model: 'claude-opus-5-5',
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              name: 'TodoWrite',
              input: {
                todos: [
                  { content: '实现解析器', status: 'completed' },
                  { content: '接入面板', status: 'in_progress' }
                ]
              }
            }
          ],
          usage: {
            input_tokens: 1200,
            cache_read_input_tokens: 250_000,
            cache_creation_input_tokens: 800,
            output_tokens: 160
          }
        }
      })
    ])
    const m = computeSessionMetrics(sess, Date.now())
    assert.equal(m.contextUsed, 252_000)
    assert.equal(m.contextMax, 1_000_000)
    assert.equal(m.contextPercent, 25)
    assert.equal(m.liveTps, 80)
    assert.equal(sess.aiTodos.length, 2)
    assert.equal(sess.aiTodos[0].status, 'done')
    assert.equal(sess.aiTodos[1].status, 'in_progress')
  })

  test('parses Codex explicit context window, cached input without double counting, and update_plan', () => {
    const sess = createParsedSession({
      agent: 'codex',
      filePath: '/tmp/codex.jsonl',
      sessionIdHint: 'x1',
      mtimeMs: Date.now(),
      sizeBytes: 100,
      isSubagentHint: false
    })
    const t0 = new Date(Date.now() - 3000).toISOString()
    const t1 = new Date(Date.now() - 1000).toISOString()
    applyCodexLines(sess, [
      JSON.stringify({ type: 'turn_context', timestamp: t0, payload: { cwd: '/repo', model: 'gpt-6.2-astra' } }),
      JSON.stringify({
        type: 'response_item',
        timestamp: t0,
        payload: {
          type: 'function_call',
          name: 'update_plan',
          arguments: JSON.stringify({ plan: [{ step: '检查接口', status: 'in_progress' }] })
        }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: t1,
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 828_400,
            total_token_usage: { total_tokens: 106_000 },
            last_token_usage: {
              input_tokens: 105_709,
              cached_input_tokens: 105_600,
              cache_write_input_tokens: 0,
              output_tokens: 200,
              reasoning_output_tokens: 40
            }
          }
        }
      })
    ])
    const m = computeSessionMetrics(sess, Date.now())
    assert.equal(m.contextUsed, 105_709)
    assert.equal(m.contextMax, 828_400)
    assert.equal(m.contextPercent, 13)
    assert.equal(m.liveTps, 100)
    assert.equal(sess.aiTodos.length, 1)
    assert.equal(sess.aiTodos[0].text, '检查接口')
  })

  test('parses Antigravity context fill and update_steps', () => {
    const sess = createParsedSession({
      agent: 'antigravity',
      filePath: '/tmp/transcript.jsonl',
      sessionIdHint: 'ag1',
      mtimeMs: Date.now(),
      sizeBytes: 100,
      isSubagentHint: false
    })
    const t0 = new Date(Date.now() - 5000).toISOString()
    const t1 = new Date(Date.now() - 2000).toISOString()
    applyAntigravityLines(sess, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: t0, content: 'Command Working Directory: /repo\n做一个插件' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: t1,
        status: 'DONE',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 18_000,
        cache_read_tokens: 192_000,
        output_tokens: 600,
        tool_calls: [
          {
            name: 'update_steps',
            args: { steps: [{ title: '核对接口', status: 'done' }, { title: '写面板', status: 'in_progress' }] }
          }
        ]
      })
    ])
    const m = computeSessionMetrics(sess, Date.now())
    assert.equal(m.contextUsed, 210_000)
    assert.equal(m.contextMax, 1_000_000)
    assert.equal(m.contextPercent, 21)
    assert.equal(sess.aiTodos.length, 2)
    assert.equal(sess.aiTodos[1].text, '写面板')
  })

  test('strips the English Orca handoff preamble from session titles (regression)', () => {
    const sess = createParsedSession({
      agent: 'antigravity',
      filePath: '/tmp/ag-handoff/transcript.jsonl',
      sessionIdHint: 'ag-handoff',
      mtimeMs: Date.now(),
      sizeBytes: 100,
      isSubagentHint: false
    })
    // 与真实 Antigravity 交接会话首条 USER_INPUT 同构：说明 + 旧对话摘录 + marker + 真正的用户消息
    const handoff = [
      '<USER_REQUEST>',
      'The saved chat history below provides context for the new user message that follows it.',
      'The prior provider session is read-only context; do not resume or modify it.',
      '',
      'Recent saved chat context (earlier messages may be omitted below):',
      '````text',
      '[Orca: some saved chat messages or tool details omitted from this excerpt]',
      '',
      '[user] 帮我看看 Orca 有什么好用的插件',
      '',
      '[assistant] 已收尾，可归档',
      '````',
      '',
      'Treat workspace files as authoritative if they differ from the transcript.',
      '',
      'Use the current user message for instructions.[Image #1] 我想要直观看到当前上下文额度总量和每秒 token 数。',
      '</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'The current local time is: 2026-12-07T04:15:06-08:00.',
      '</ADDITIONAL_METADATA>'
    ].join('\n')
    applyAntigravityLines(sess, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: new Date().toISOString(), content: handoff })
    ])
    assert.equal(sess.title, '我想要直观看到当前上下文额度总量和每秒 token 数。')

    // 普通 Antigravity 消息只取 <USER_REQUEST> 里的原话
    assert.equal(
      extractUserTitle('<USER_REQUEST>\n那就先做一个吧\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: x\n</ADDITIONAL_METADATA>'),
      '那就先做一个吧'
    )
    // 交接正文被截断、拿不到 marker 时不显示英文
    assert.equal(extractUserTitle('The saved chat history below provides context for the new user message that follows it.\n[user] 旧消息'), null)

    // Orca 会话历史 / 宿主给的截断英文标题一律视为不可用
    assert.equal(cleanHostTitle('The saved chat history below provides context for the new user message that follows it. The p...'), '')
    assert.equal(cleanHostTitle('The saved chat history below provides context for the new …'), '')
    assert.equal(cleanHostTitle('⠂ 修复登录验证'), '修复登录验证')

    // Orca 派工前言：取 === TASK === 之后的任务正文；日志截掉标记时回退
    assert.equal(
      extractUserTitle('You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\n...\n=== TASK ===\n请对 **Session Cockpit** 做一轮精修'),
      '请对 Session Cockpit 做一轮精修'
    )
    assert.equal(extractUserTitle('You are working inside Orca, a multi-agent IDE.\n<truncated 7991 bytes>\n。如果手机上'), null)

    // 标题优先级：具体宿主标题 → 首条用户消息 → 工作区显示名 → 通用称呼
    const englishHistory = 'The saved chat history below provides context for the new user message that follows it. The p...'
    assert.equal(
      workerMod.pickSessionTitle({ hostTitle: '驾驶舱｜精修', historyTitle: englishHistory, parsedTitle: sess.title, workspaceName: '日常助理', agent: 'antigravity' }),
      '驾驶舱｜精修'
    )
    assert.equal(
      workerMod.pickSessionTitle({ hostTitle: 'Antigravity Chat', historyTitle: englishHistory, parsedTitle: sess.title, workspaceName: '日常助理', agent: 'antigravity' }),
      '我想要直观看到当前上下文额度总量和每秒 token 数。'
    )
    assert.equal(
      workerMod.pickSessionTitle({ hostTitle: 'Antigravity Chat', historyTitle: englishHistory, parsedTitle: null, workspaceName: '日常助理', agent: 'antigravity' }),
      '日常助理'
    )
    assert.equal(
      workerMod.pickSessionTitle({ hostTitle: null, historyTitle: englishHistory, parsedTitle: null, workspaceName: null, agent: 'antigravity' }),
      'Antigravity 会话'
    )
  })

  test('parses git porcelain and numstat accurately', () => {
    const porcelain = '## main...origin/main\0 M src/a.ts\0A  src/b.ts\0?? notes.md\0'
    const parsed = parsePorcelainZ(porcelain)
    assert.equal(parsed.branch, 'main')
    assert.equal(parsed.entries.length, 3)
    assert.equal(parsed.entries[1].staged, true)
    assert.equal(parsed.entries[2].untracked, true)

    const stats = parseNumstat('12\t4\tsrc/a.ts\n30\t0\tsrc/b.ts\n')
    assert.deepEqual(stats.get('src/a.ts'), { added: 12, deleted: 4 })
    assert.deepEqual(stats.get('src/b.ts'), { added: 30, deleted: 0 })
  })

  test('parses Orca account list quotas cleanly', () => {
    const q = parseAccountListQuotas({
      ok: true,
      result: {
        rateLimits: {
          claude: { status: 'ok', session: { usedPercent: 83 }, weekly: { usedPercent: 39 } },
          antigravity: { status: 'ok', session: { usedPercent: 3 }, weekly: { usedPercent: 26 } }
        }
      }
    })
    assert.equal(q.claude.session5h?.remainingPercent, 17)
    assert.equal(q.claude.weekly7d?.remainingPercent, 61)
    assert.equal(q.antigravity.session5h?.remainingPercent, 97)
  })

  test('parses Orca Bot needs_you items with decision question and skips snoozed ones', () => {
    const now = 2_000_000
    const bots = parseBotList({
      ok: true,
      result: { bots: [{ id: 'bot-1', name: 'HelperBot' }] }
    })
    assert.equal(bots.length, 1)

    const items = parseBotNeedsYouItems(
      bots[0],
      {
        ok: true,
        result: {
          items: [
            {
              uid: 'u1',
              number: 10,
              title: '检查测试包',
              status: 'needs_you',
              chat: { id: 'chat-1' },
              question: {
                gist: '备用摘要',
                decisions: [{ question: '测试包收到并确认正常了吗？' }]
              },
              snoozedUntil: null,
              updatedAt: now - 1000
            },
            {
              uid: 'u2',
              number: 11,
              title: '稍后提醒项',
              status: 'needs_you',
              snoozedUntil: now + 60_000,
              updatedAt: now
            },
            {
              uid: 'u3',
              number: 12,
              title: '已完成项',
              status: 'in_progress',
              updatedAt: now
            }
          ]
        }
      },
      now
    )
    assert.equal(items.length, 1)
    assert.equal(items[0].kind, 'bot')
    assert.equal(items[0].workspaceName, 'HelperBot')
    assert.equal(items[0].title, '#10 检查测试包')
    assert.equal(items[0].reason, '测试包收到并确认正常了吗？')
    assert.equal(items[0].botId, 'bot-1')
    assert.equal(items[0].botChatId, 'chat-1')
  })

  test('worker handles personal todos lifecycle and status bar update', async () => {
    const host = mockHost({
      results: {
        'workspace.list': { workspaces: [{ id: 'ws-1', kind: 'folder', name: '日常助理', path: '/tmp/nonexistent-ws', branch: null, hostId: 'local' }], truncated: false },
        'workspace.readContext': { workspaceId: 'ws-1', branch: '', displayName: '日常助理', terminals: [] },
        'agents.list': { agents: [] },
        'agent.listSessions': { sessions: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    const worker = await mountWorker(workerMod, { host })
    try {
      const added = (await worker.request('cockpit.todoAdd', { text: '测试随手待办' })) as { personalTodos: Array<{ id: string; text: string; done: boolean }> }
      assert.equal(added.personalTodos.length, 1)
      assert.equal(added.personalTodos[0].text, '测试随手待办')
      assert.equal(added.personalTodos[0].done, false)

      const toggled = (await worker.request('cockpit.todoToggle', { id: added.personalTodos[0].id })) as { personalTodos: Array<{ done: boolean }> }
      assert.equal(toggled.personalTodos[0].done, true)

      const cleared = (await worker.request('cockpit.todoClearDone')) as { personalTodos: unknown[] }
      assert.equal(cleared.personalTodos.length, 0)

      // Emit waiting event from another workspace and verify cross-task confirmation prompt
      await worker.emit('agent.status.changed', {
        workspaceId: 'ws-other',
        paneKey: 'pane-2',
        terminalId: 'term-2',
        title: '后台重构任务',
        state: 'waiting',
        receivedAt: Date.now()
      })
      const snapWithWait = (await worker.request('cockpit.get')) as {
        waitingConfirmations: Array<{ title: string; kind: string; terminalId: string | null }>
      }
      assert.ok(snapWithWait.waitingConfirmations.some((w) => w.title === '后台重构任务' && w.terminalId === 'term-2'))

      // Once that pane returns to working, confirmation alert clears
      await worker.emit('agent.status.changed', {
        workspaceId: 'ws-other',
        paneKey: 'pane-2',
        terminalId: 'term-2',
        title: '后台重构任务',
        state: 'working',
        receivedAt: Date.now()
      })
      const snapCleared = (await worker.request('cockpit.get')) as {
        waitingConfirmations: Array<{ title: string }>
      }
      assert.equal(snapCleared.waitingConfirmations.some((w) => w.title === '后台重构任务'), false)

      // 宿主事件带着英文交接标题时，回退到工作区显示名
      await worker.emit('agent.status.changed', {
        workspaceId: 'ws-1',
        paneKey: 'pane-3',
        terminalId: 'term-3',
        title: 'The saved chat history below provides context for the new …',
        state: 'blocked',
        receivedAt: Date.now()
      })
      const snapHandoff = (await worker.request('cockpit.get')) as {
        waitingConfirmations: Array<{ title: string; terminalId: string | null }>
      }
      const handoffItem = snapHandoff.waitingConfirmations.find((w) => w.terminalId === 'term-3')
      assert.ok(handoffItem)
      assert.equal(handoffItem?.title, '日常助理')
      assert.equal(worker.refusals.length, 0)
    } finally {
      await worker.deactivate()
    }
  })

  test('extracts waiting confirmation question and clears after user replies', () => {
    const sess = createParsedSession({
      agent: 'claude',
      filePath: '/tmp/claude-ask.jsonl',
      sessionIdHint: 'ask1',
      mtimeMs: Date.now(),
      sizeBytes: 100,
      isSubagentHint: false
    })
    applyClaudeLines(sess, [
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date().toISOString(),
        message: {
          id: 'm1',
          model: 'claude-opus-5-5',
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              name: 'AskUserQuestion',
              input: { questions: [{ question: '要保留旧配置还是直接覆盖？' }] }
            }
          ]
        }
      })
    ])
    assert.equal(sess.state, 'waiting')
    assert.equal(sess.waitingKind, 'question')
    assert.equal(sess.waitingReason, '要保留旧配置还是直接覆盖？')

    applyClaudeLines(sess, [
      JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { content: '直接覆盖' } })
    ])
    assert.equal(sess.state, 'working')
    assert.equal(sess.waitingReason, null)
  })

  test('panel module compiles cleanly and formats token totals and reset times concisely', () => {
    assert.equal(fmtTokens(0), '0')
    assert.equal(fmtTokens(950), '950')
    assert.equal(fmtTokens(118_400), '118K')
    assert.equal(fmtTokens(1_000_000), '1M')
    assert.equal(fmtTokens(4_280_000), '4.28M')
    assert.equal(fmtTokens(48_600_000), '48.6M')
    const now = Date.UTC(2026, 11, 7, 12, 0, 0)
    assert.equal(
      fmtResetTime({ usedPercent: 2, remainingPercent: 98, resetsAt: now + 4 * 3600_000 + 45 * 60_000, resetDescription: null }, now),
      '4h45m'
    )
    assert.equal(
      fmtResetTime({ usedPercent: 40, remainingPercent: 60, resetsAt: null, resetDescription: 'Sun 7:00 PM' }, now),
      '周日7:00PM'
    )
  })

  test('live local transcript hot scan completes rapidly with valid context ratios', () => {
    const store = new TranscriptStore()
    try {
      const t0 = Date.now()
      const sessions = store.refresh(true)
      const elapsedMs = Date.now() - t0
      assert.ok(elapsedMs < 5000, `hot scan took too long: ${elapsedMs}ms`)
      for (const s of sessions.slice(0, 10)) {
        const m = computeSessionMetrics(s)
        assert.ok(m.contextPercent >= 0 && m.contextPercent <= 100)
        assert.ok(m.contextMax >= 32_000)
      }
    } finally {
      store.stop()
    }
  })
})
