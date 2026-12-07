import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { ChangedFileStat, GitChangesSnapshot } from './protocol'

const SAFE_GIT_FLAGS = [
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '-c', 'gc.auto=0'
] as const

const MAX_FILES_SHOWN = 40
const MAX_UNTRACKED_COUNT_FILES = 20
const MAX_UNTRACKED_BYTES = 512 * 1024

function runGit(cwd: string, args: readonly string[], timeoutMs = 4000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...SAFE_GIT_FLAGS, '-C', cwd, ...args],
      {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
      },
      (err, stdout) => {
        if (err) reject(err)
        else resolve(stdout)
      }
    )
  })
}

export function parseNumstat(output: string): Map<string, { added: number; deleted: number }> {
  const map = new Map<string, { added: number; deleted: number }>()
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const addRaw = parts[0]
    const delRaw = parts[1]
    const filePath = parts.slice(2).join('\t').trim()
    if (!filePath) continue
    const added = addRaw === '-' ? 0 : Math.max(0, Number.parseInt(addRaw, 10) || 0)
    const deleted = delRaw === '-' ? 0 : Math.max(0, Number.parseInt(delRaw, 10) || 0)
    const prev = map.get(filePath)
    if (prev) {
      prev.added += added
      prev.deleted += deleted
    } else {
      map.set(filePath, { added, deleted })
    }
  }
  return map
}

export interface PorcelainEntry {
  path: string
  xy: string
  staged: boolean
  untracked: boolean
}

export function parsePorcelainZ(output: string): { branch: string | null; entries: PorcelainEntry[] } {
  const tokens = output.split('\0')
  let branch: string | null = null
  const entries: PorcelainEntry[] = []

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token) continue
    if (token.startsWith('## ')) {
      const rest = token.slice(3).trim()
      if (rest.startsWith('No commits yet on ')) {
        branch = rest.slice('No commits yet on '.length).trim() || null
      } else if (rest.startsWith('HEAD (no branch)')) {
        branch = 'HEAD'
      } else {
        branch = rest.split('...')[0]?.trim() || null
      }
      continue
    }
    if (token.length < 4) continue
    const x = token[0]
    const y = token[1]
    const xy = `${x}${y}`
    const filePath = token.slice(3)
    if ((x === 'R' || x === 'C' || y === 'R' || y === 'C') && i + 1 < tokens.length) {
      // Skip original path token for rename/copy in -z format
      i++
    }
    if (!filePath) continue
    const untracked = xy === '??'
    const staged = !untracked && x !== ' ' && x !== '?'
    entries.push({ path: filePath, xy, staged, untracked })
  }

  return { branch, entries }
}

function countUntrackedLines(cwd: string, relPath: string): number {
  try {
    const abs = path.join(cwd, relPath)
    const st = fs.statSync(abs)
    if (!st.isFile() || st.size === 0 || st.size > MAX_UNTRACKED_BYTES) return 0
    const buf = fs.readFileSync(abs)
    // Skip binary files containing null bytes
    if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) return 0
    let lines = 1
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 10) lines++
    }
    if (buf[buf.length - 1] === 10) lines--
    return Math.max(0, lines)
  } catch {
    return 0
  }
}

export function emptyGitSnapshot(isGitRepo = false, error: string | null = null): GitChangesSnapshot {
  return {
    isGitRepo,
    branch: null,
    fileCount: 0,
    totalAdded: 0,
    totalDeleted: 0,
    stagedCount: 0,
    files: [],
    truncated: false,
    error
  }
}

export async function readGitChangesSummary(cwd: string | null | undefined): Promise<GitChangesSnapshot> {
  if (!cwd || !fs.existsSync(cwd)) {
    return emptyGitSnapshot(false)
  }

  try {
    const inside = (await runGit(cwd, ['rev-parse', '--is-inside-work-tree'])).trim()
    if (inside !== 'true') {
      return emptyGitSnapshot(false)
    }
  } catch {
    return emptyGitSnapshot(false)
  }

  try {
    const [statusOut, unstagedOut, stagedOut] = await Promise.all([
      runGit(cwd, ['status', '--porcelain=v1', '-b', '-z', '--untracked-files=normal']),
      runGit(cwd, ['diff', '--numstat']).catch(() => ''),
      runGit(cwd, ['diff', '--cached', '--numstat']).catch(() => '')
    ])

    const { branch, entries } = parsePorcelainZ(statusOut)
    const unstagedStats = parseNumstat(unstagedOut)
    const stagedStats = parseNumstat(stagedOut)

    let totalAdded = 0
    let totalDeleted = 0
    let stagedCount = 0
    let untrackedCounted = 0
    const allFiles: ChangedFileStat[] = []

    for (const entry of entries) {
      if (entry.staged) stagedCount++
      let added = 0
      let deleted = 0
      if (entry.untracked) {
        if (untrackedCounted < MAX_UNTRACKED_COUNT_FILES) {
          added = countUntrackedLines(cwd, entry.path)
          untrackedCounted++
        }
      } else {
        const u = unstagedStats.get(entry.path)
        const s = stagedStats.get(entry.path)
        added = (u?.added ?? 0) + (s?.added ?? 0)
        deleted = (u?.deleted ?? 0) + (s?.deleted ?? 0)
      }
      totalAdded += added
      totalDeleted += deleted

      const statusCode = entry.untracked
        ? 'A'
        : entry.xy.includes('D')
          ? 'D'
          : entry.xy.includes('R')
            ? 'R'
            : entry.xy.includes('A')
              ? 'A'
              : 'M'

      allFiles.push({
        path: entry.path,
        status: statusCode,
        added,
        deleted,
        staged: entry.staged,
        untracked: entry.untracked
      })
    }

    // Sort by biggest churn first so the most meaningful edits sit at the top
    allFiles.sort((a, b) => b.added + b.deleted - (a.added + a.deleted) || a.path.localeCompare(b.path))

    return {
      isGitRepo: true,
      branch,
      fileCount: allFiles.length,
      totalAdded,
      totalDeleted,
      stagedCount,
      files: allFiles.slice(0, MAX_FILES_SHOWN),
      truncated: allFiles.length > MAX_FILES_SHOWN,
      error: null
    }
  } catch (err) {
    return emptyGitSnapshot(true, err instanceof Error ? err.message : 'Git 状态读取失败')
  }
}
