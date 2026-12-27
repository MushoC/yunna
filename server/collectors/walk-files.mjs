// Shared read-only root detection and recent-file directory walkers for built-in Yunna collectors.

import fs from 'node:fs'
import path from 'node:path'

const EXPECTED_WALK_ERRORS = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'ELOOP'])

function isExpectedWalkError(err) {
  return Boolean(err && typeof err === 'object' && 'code' in err && EXPECTED_WALK_ERRORS.has(String(err.code)))
}

/**
 * Count recently modified files matching `predicate` under `rootDir` (bounded by `maxDepth` and `cap`).
 * @param {string} rootDir
 * @param {{ cutoffMs: number, maxDepth?: number, cap?: number, predicate: (entryName: string, fullPath: string) => boolean }} opts
 * @returns {number}
 */
export function countRecentFiles(rootDir, { cutoffMs, maxDepth = 5, cap = 200, predicate }) {
  if (!fs.existsSync(rootDir)) return 0
  let count = 0
  const walk = (cur, depth) => {
    if (depth > maxDepth || count > cap) return
    let entries
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true })
    } catch (err) {
      if (!isExpectedWalkError(err)) {
        console.warn(`[yunna-collector] readdir failed (${cur}): ${err instanceof Error ? err.message : String(err)}`)
      }
      return
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name)
      if (ent.isDirectory()) {
        walk(full, depth + 1)
      } else if (ent.isFile() && predicate(ent.name, full)) {
        try {
          if (fs.statSync(full).mtimeMs >= cutoffMs) count += 1
        } catch (err) {
          if (!isExpectedWalkError(err)) {
            console.warn(`[yunna-collector] stat failed (${full}): ${err instanceof Error ? err.message : String(err)}`)
          }
        }
      }
    }
  }
  walk(rootDir, 0)
  return count
}

/**
 * Which log roots exist, and how many files changed recently. `recentWindowMs: 0` skips the count: it walks every tree
 * synchronously (3 s on a cold disk cache) and only the setup page shows it.
 * @param {{ path: string, label: string }[]} roots
 * @param {{ recentWindowMs?: number, subdir?: string, maxDepth: number, predicate: (entryName: string) => boolean }} opts
 */
export function detectRoots(roots, { recentWindowMs = 7 * 24 * 60 * 60_000, subdir = '', ...walk }) {
  const detected = roots.map(r => {
    const exists = fs.existsSync(r.path)
    const recentFiles = !exists ? 0 : recentWindowMs === 0 ? null
      : countRecentFiles(path.join(r.path, subdir), { ...walk, cutoffMs: Date.now() - recentWindowMs })
    return { ...r, exists, recentFiles }
  })
  return { found: detected.some(r => r.exists), roots: detected }
}

/**
 * Collect recently modified files under `rootDir`, sorted oldest-first by mtimeMs. Async, so the HTTP server stays responsive.
 * @param {string} rootDir
 * @param {{ cutoffMs: number, maxDepth?: number, filter?: (fullPath: string) => boolean }} opts
 * @returns {Promise<Array<{ path: string, mtimeMs: number }>>}
 */
export async function collectRecentFiles(rootDir, { cutoffMs, maxDepth = 8, filter }) {
  const results = []
  const walk = async (cur, depth) => {
    if (depth > maxDepth) return
    let entries
    try {
      entries = await fs.promises.readdir(cur, { withFileTypes: true })
    } catch (err) {
      if (!isExpectedWalkError(err)) {
        console.warn(`[yunna-collector] readdir failed (${cur}): ${err instanceof Error ? err.message : String(err)}`)
      }
      return
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name)
      if (ent.isDirectory()) {
        await walk(full, depth + 1)
      } else if (ent.isFile()) {
        if (filter && !filter(full)) continue
        try {
          const st = await fs.promises.stat(full)
          if (st.mtimeMs >= cutoffMs) results.push({ path: full, mtimeMs: st.mtimeMs })
        } catch (err) {
          if (!isExpectedWalkError(err)) {
            console.warn(`[yunna-collector] stat failed (${full}): ${err instanceof Error ? err.message : String(err)}`)
          }
        }
      }
    }
  }
  await walk(rootDir, 0)
  return results.sort((a, b) => a.mtimeMs - b.mtimeMs)
}
