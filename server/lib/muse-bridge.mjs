// Lightweight, read-mostly bridge for standalone Sparkling Muse lab status & pause.flag circuit-breaker.
// Pure async fs.promises — zero sync I/O, zero raw home paths in responses.

import { spawn } from 'node:child_process'
import fsp from 'node:fs/promises'
import path from 'node:path'

/** @param {number} pid */
function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

/** @param {string} filePath */
async function readJsonSafe(filePath) {
  try {
    const text = await fsp.readFile(filePath, 'utf8')
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR' || err instanceof SyntaxError) return null
    return null
  }
}

/** @param {string} filePath */
async function fileExists(filePath) {
  try {
    const st = await fsp.stat(filePath)
    return st.isFile()
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return false
    return false
  }
}

/** @param {string} dirPath */
async function dirExists(dirPath) {
  try {
    const st = await fsp.stat(dirPath)
    return st.isDirectory()
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return false
    return false
  }
}

/**
 * Inspect standalone Sparkling Muse lab directory (default `~/muse-lab`) without mutating state.
 * @param {string} labDir
 */
export async function readMuseStatus(labDir) {
  const available = await dirExists(labDir)
  const paused = await fileExists(path.join(labDir, 'pause.flag'))
  const showcaseAvailable = await fileExists(path.join(labDir, 'showcase', 'index.html'))

  if (!available) {
    return {
      available: false,
      paused,
      phase: paused ? 'paused' : 'unavailable',
      active_run_id: null,
      latest_run_title: null,
      latest_run_status: null,
      shown_count: 0,
      active_providers: 0,
      updated_at: null,
      showcase_available: showcaseAvailable,
    }
  }

  // 1. Live pass.lock check
  let lockActive = false
  const lockJson = await readJsonSafe(path.join(labDir, 'pass.lock'))
  if (lockJson && !Array.isArray(lockJson) && typeof lockJson.pid === 'number') {
    lockActive = isPidAlive(lockJson.pid)
  }

  // 2. auto-state.json summary
  let activeProviders = 0
  let latestAutoTs = null
  const autoState = await readJsonSafe(path.join(labDir, 'auto-state.json'))
  if (autoState && !Array.isArray(autoState) && autoState.providers && typeof autoState.providers === 'object') {
    const entries = Object.values(autoState.providers)
    activeProviders = entries.length
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue
      for (const field of ['observed_at', 'last_triggered_at']) {
        const val = entry[field]
        if (typeof val === 'string' && (!latestAutoTs || val > latestAutoTs)) latestAutoTs = val
      }
    }
  }

  // 3. Recent runs scan (newest 12 directories)
  let activeRunId = null
  let latestRunTitle = null
  let latestRunStatus = null
  let latestRunUpdated = null
  let shownCount = 0

  const runsDir = path.join(labDir, 'runs')
  try {
    const ents = await fsp.readdir(runsDir, { withFileTypes: true })
    const dirs = ents
      .filter(e => e.isDirectory() && !e.name.startsWith('.'))
      .map(e => e.name)
      .sort()
      .reverse()
      .slice(0, 12)

    for (const runId of dirs) {
      const runDir = path.join(runsDir, runId)
      const runJson = await readJsonSafe(path.join(runDir, 'run.json'))
      const workMeta = await readJsonSafe(path.join(runDir, 'work', 'muse.json'))
      const title = typeof workMeta?.title === 'string' && workMeta.title.trim()
        ? workMeta.title.trim().slice(0, 80)
        : (typeof runJson?.title === 'string' && runJson.title.trim() ? runJson.title.trim().slice(0, 80) : null)
      const status = typeof runJson?.status === 'string' ? runJson.status : null
      const updated = typeof runJson?.updated_at === 'string' ? runJson.updated_at : null

      if (status === 'shown') shownCount += 1
      if (!activeRunId && (status === 'planned' || status === 'building' || status === 'judging')) {
        activeRunId = runId
      }
      if (!latestRunTitle && title) {
        latestRunTitle = title
        latestRunStatus = status
        latestRunUpdated = updated
      } else if (!latestRunStatus && status) {
        latestRunStatus = status
        latestRunUpdated = updated
      }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
      console.warn(`[yunna-muse] runs scan skipped: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const isRunning = lockActive || Boolean(activeRunId)
  const phase = paused ? 'paused' : isRunning ? 'active' : 'idle'

  return {
    available: true,
    paused,
    phase,
    active_run_id: activeRunId,
    latest_run_title: latestRunTitle,
    latest_run_status: latestRunStatus,
    shown_count: shownCount,
    active_providers: activeProviders,
    updated_at: latestRunUpdated ?? latestAutoTs,
    showcase_available: showcaseAvailable,
  }
}

/**
 * Toggle ~/muse-lab/pause.flag so Sparkling Muse auto scheduler skips new rounds cleanly.
 * @param {string} labDir
 * @param {boolean} paused
 * @param {number} [nowMs]
 */
export async function setMusePaused(labDir, paused, nowMs = Date.now()) {
  const flagPath = path.join(labDir, 'pause.flag')
  if (paused) {
    await fsp.mkdir(labDir, { recursive: true, mode: 0o700 })
    const payload = JSON.stringify({ paused: true, by: 'yunna', at: new Date(nowMs).toISOString() }) + '\n'
    await fsp.writeFile(flagPath, payload, { encoding: 'utf8', mode: 0o600 })
  } else {
    try {
      await fsp.unlink(flagPath)
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
  }
  return readMuseStatus(labDir)
}

/**
 * Open standalone Sparkling Muse showcase HTML in the user's default browser (external to Yunna).
 * @param {string} labDir
 */
export async function openMuseShowcaseFile(labDir) {
  const file = path.join(labDir, 'showcase', 'index.html')
  if (!(await fileExists(file))) return { ok: false, opened: false }
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', file] : [file]
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
    child.unref()
    return { ok: true, opened: true }
  } catch (err) {
    console.warn(`[yunna-muse] failed to launch showcase: ${err instanceof Error ? err.message : String(err)}`)
    return { ok: false, opened: false }
  }
}
