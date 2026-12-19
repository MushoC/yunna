// Shared read-only recent-file directory walkers for built-in Yunna collectors.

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
 * Collect recently modified file paths under `rootDir`, sorted oldest-first by mtimeMs.
 * @param {string} rootDir
 * @param {{ cutoffMs: number, maxDepth?: number, filter?: (fullPath: string) => boolean }} opts
 * @returns {string[]}
 */
export function collectRecentFiles(rootDir, { cutoffMs, maxDepth = 8, filter }) {
  const results = []
  const walk = (cur, depth) => {
    if (depth > maxDepth) return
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
      } else if (ent.isFile()) {
        if (filter && !filter(full)) continue
        try {
          const st = fs.statSync(full)
          if (st.mtimeMs >= cutoffMs) results.push({ path: full, mtimeMs: st.mtimeMs })
        } catch (err) {
          if (!isExpectedWalkError(err)) {
            console.warn(`[yunna-collector] stat failed (${full}): ${err instanceof Error ? err.message : String(err)}`)
          }
        }
      }
    }
  }
  walk(rootDir, 0)
  results.sort((a, b) => a.mtimeMs - b.mtimeMs)
  return results.map(r => r.path)
}
