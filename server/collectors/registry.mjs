// Pluggable Collector Registry for Yunna.
// Manages built-in & community CollectorPlugin implementations:
//   1. Zero-config auto-detection of installed local AI tools & log roots
//   2. User-controlled enable/disable per collector
//   3. Unified incremental file tailing + 7-day hot bootstrap + fs.watch

import os from 'node:os'
import path from 'node:path'
import { createProjectResolver } from '../lib/canonical-project.mjs'
import { createDebouncedTailWatcher, IncrementalFileTailer } from './incremental-tailer.mjs'
import { buildLineSkippedEvent, ingestNormalized, preloadNativeTitles } from './normalizers-common.mjs'
import { claudeCollector } from './claude.mjs'
import { codexCollector } from './codex.mjs'
import { piCollector } from './pi.mjs'
import { kimiCollector } from './kimi.mjs'
import { antigravityCollector } from './antigravity.mjs'
import { grokCollector } from './grok.mjs'
import { collectRecentFiles } from './walk-files.mjs'

export const HOT_BOOTSTRAP_WINDOW_MS = 7 * 24 * 60 * 60_000
const HOT_SCAN_MAX_DEPTH = 8
const TAIL_COMMIT_BATCH = 500
const YIELD_BUDGET_MS = 10

export function validateCollectorPlugin(plugin) {
  if (!plugin || typeof plugin !== 'object') throw new Error('CollectorPlugin must be an object')
  for (const field of ['id', 'name', 'vendor', 'kind']) {
    if (typeof plugin[field] !== 'string' || !plugin[field].trim()) {
      throw new Error(`CollectorPlugin missing required string field: ${field}`)
    }
  }
  if (typeof plugin.detect !== 'function') {
    throw new Error(`CollectorPlugin(${plugin.id}) must implement detect({ homeDir })`)
  }
  if (plugin.kind === 'jsonl' && typeof plugin.normalizeLine !== 'function') {
    throw new Error(`JSONL CollectorPlugin(${plugin.id}) must implement normalizeLine(line, ctx)`)
  }
  if (plugin.kind === 'custom' && typeof plugin.createWatcher !== 'function') {
    throw new Error(`Custom CollectorPlugin(${plugin.id}) must implement createWatcher(opts)`)
  }
  return plugin
}

export function createBuiltinCollectors() {
  return [
    claudeCollector,
    codexCollector,
    kimiCollector,
    piCollector,
    antigravityCollector,
    grokCollector,
  ]
}

export function createCollectorRegistry(plugins = createBuiltinCollectors()) {
  const map = new Map()
  for (const p of plugins) {
    validateCollectorPlugin(p)
    map.set(p.id, p)
  }

  function register(plugin) {
    validateCollectorPlugin(plugin)
    map.set(plugin.id, plugin)
  }

  function list() {
    return [...map.values()]
  }

  function get(id) {
    return map.get(id) ?? null
  }

  function detectAll({ homeDir = os.homedir(), enabledMap = null, recentWindowMs = undefined } = {}) {
    return list().map(plugin => {
      const detected = plugin.detect({ homeDir, recentWindowMs })
      const defaultEnabled = detected.found
      const enabled = enabledMap && Object.hasOwn(enabledMap, plugin.id)
        ? Boolean(enabledMap[plugin.id])
        : defaultEnabled
      return {
        id: plugin.id,
        name: plugin.name,
        vendor: plugin.vendor,
        kind: plugin.kind,
        source_app: plugin.sourceApp ?? plugin.id,
        description: plugin.description ?? '',
        found: detected.found,
        enabled,
        roots: detected.roots,
      }
    })
  }

  return { register, list, get, detectAll }
}

/**
 * Start active collectors based on registry + user-enabled collector IDs.
 * Completely read-only against source log directories.
 */
export function startCollectorManager({
  registry = undefined,
  hostDb = undefined,
  hostId = undefined,
  pricingService = null,
  homeDir = os.homedir(),
  enabledIds = null,
  hotWindowMs = HOT_BOOTSTRAP_WINDOW_MS,
  watch = true,
  onEventsCommitted = null,
} = {}) {
  const detected = registry.detectAll({ homeDir, recentWindowMs: 0 })
  const enabledSet = enabledIds ? new Set(enabledIds) : new Set(detected.filter(d => d.found).map(d => d.id))
  const resolveProject = createProjectResolver({ homeDir })
  const resolveProjectId = raw => resolveProject(raw, raw)

  const jsonlPlugins = []
  const customWatchers = []
  const watchers = []

  const tailer = new IncrementalFileTailer({
    hostDb,
    collectorId: 'yunna-jsonl-tailer',
  })

  const pluginByRoot = []
  for (const item of detected) {
    if (!enabledSet.has(item.id) || !item.found) continue
    const plugin = registry.get(item.id)
    if (!plugin) continue
    const existingRoots = item.roots.filter(r => r.exists)
    if (existingRoots.length === 0) continue

    if (plugin.kind === 'jsonl') {
      jsonlPlugins.push({ plugin, roots: existingRoots })
      for (const r of existingRoots) {
        pluginByRoot.push({ root: path.resolve(r.path), plugin })
      }
    } else if (plugin.kind === 'custom') {
      const w = plugin.createWatcher({
        hostDb,
        hostId,
        pricingService,
        resolveProjectId,
        roots: existingRoots,
        hotWindowMs,
        watch,
        onEventsCommitted,
      })
      customWatchers.push({ plugin, watcher: w })
    }
  }

  async function ingestJsonlFile(filePath, plugin) {
    if (plugin.shouldIncludeFile && !plugin.shouldIncludeFile(filePath)) return { committed: 0 }
    let pendingEvents = []
    let pendingLinks = []
    let totalCommitted = 0

    // 写入攒下的一批，返回新入库的条数（提交后再通知订阅方去库里取）
    const writeBatch = () => {
      const { events } = ingestNormalized(hostDb, { events: pendingEvents, links: pendingLinks })
      pendingEvents = []
      pendingLinks = []
      totalCommitted += events.inserted
      return events.inserted
    }
    const notify = inserted => {
      if (inserted === 0 || !onEventsCommitted) return
      try {
        onEventsCommitted()
      } catch (err) {
        console.warn(`[yunna-collector] onEventsCommitted failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const titles = await preloadNativeTitles(plugin.id, filePath)
    if (closed) return { committed: 0 } // 读标题时已关闭：库也关了，别再开读
    await tailer.tailFile(filePath, {
      onLine: (line, meta) => {
        try {
          const out = plugin.normalizeLine(line, {
            originHost: hostId,
            parserState: meta.parserState,
            pricing: pricingService,
            resolveProjectId,
            rawRef: { path: filePath, line: meta.lineNo, offset: meta.byteOffset },
            ...titles,
          })
          if (out?.events?.length) pendingEvents.push(...out.events)
          if (out?.links?.length) pendingLinks.push(...out.links)
        } catch (err) {
          console.warn(`[yunna-collector:${plugin.id}] skipped malformed line (${filePath}:${meta.lineNo}): ${err instanceof Error ? err.message : String(err)}`)
        }
        if (pendingEvents.length >= TAIL_COMMIT_BATCH || pendingLinks.length >= TAIL_COMMIT_BATCH) {
          notify(writeBatch())
        }
      },
      onOversizedLine: meta => {
        const skipped = buildLineSkippedEvent(meta, {
          format: plugin.id,
          originHost: hostId,
        })
        if (skipped) pendingEvents.push(skipped)
      },
      // 最后一批事件和游标同一个事务提交：事件没写进去（库忙、写失败）游标就不前进，下次从原位置重读，确定性 event_id 保证不重复
      onCommit: (_cursor, persistCursor) => {
        notify(hostDb.withTransaction(() => {
          const written = writeBatch()
          persistCursor()
          return written
        }))
      },
    })
    return { committed: totalCommitted }
  }

  function findPluginForFile(filePath) {
    const resolved = path.resolve(filePath)
    for (const entry of pluginByRoot) {
      if (resolved === entry.root || resolved.startsWith(entry.root + path.sep)) {
        return entry.plugin
      }
    }
    return null
  }

  let closed = false

  async function bootstrap() {
    const cutoffMs = Date.now() - hotWindowMs
    let batchStart = Date.now()

    for (const { plugin, roots } of jsonlPlugins) {
      for (const r of roots) {
        const files = await collectRecentFiles(r.path, {
          cutoffMs,
          maxDepth: HOT_SCAN_MAX_DEPTH,
          filter: f => !plugin.shouldIncludeFile || plugin.shouldIncludeFile(f),
        })
        for (const { path: f, mtimeMs } of files) {
          if (closed) return
          try {
            r.watcher?.followFile(f, mtimeMs) // 先盯住再读：读的时候写进来的行也有通知
            await ingestJsonlFile(f, plugin)
          } catch (err) {
            console.warn(`[yunna-collector:${plugin.id}] bootstrap ingest failed (${f}): ${err instanceof Error ? err.message : String(err)}`)
          }
          if (Date.now() - batchStart >= YIELD_BUDGET_MS) {
            await new Promise(resolve => setImmediate(resolve))
            batchStart = Date.now()
          }
        }
      }
    }

    for (const { plugin, watcher } of customWatchers) {
      if (closed) return
      try {
        await watcher.bootstrap()
      } catch (err) {
        console.warn(`[yunna-collector:${plugin.id}] custom bootstrap failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  function startWatchers() {
    if (!watch) return
    for (const { plugin, roots } of jsonlPlugins) {
      for (const r of roots) {
        try {
          const w = createDebouncedTailWatcher({
            dirs: [r.path],
            recursive: true,
            filter: f => !plugin.shouldIncludeFile || plugin.shouldIncludeFile(f),
            onFile: async changedPath => {
              if (closed) return
              const target = findPluginForFile(changedPath) ?? plugin
              try {
                w.followFile(changedPath)
                await ingestJsonlFile(changedPath, target)
              } catch (err) {
                console.warn(`[yunna-collector:${target.id}] live ingest failed (${changedPath}): ${err instanceof Error ? err.message : String(err)}`)
              }
            },
          })
          r.watcher = w
          watchers.push(w)
        } catch (err) {
          console.warn(`[yunna-collector:${plugin.id}] watch setup failed (${r.path}): ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }
    for (const { plugin, watcher } of customWatchers) {
      try {
        watcher.start()
      } catch (err) {
        console.warn(`[yunna-collector:${plugin.id}] custom watch start failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  async function close() {
    closed = true
    for (const w of watchers) {
      try {
        await w.close?.()
      } catch (err) {
        console.warn(`[yunna-collector] watcher close failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    watchers.length = 0
    await tailer.drain()
    for (const { plugin, watcher } of customWatchers) {
      try {
        await watcher.close?.()
      } catch (err) {
        console.warn(`[yunna-collector:${plugin.id}] custom watcher close failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  return {
    bootstrap,
    startWatchers,
    close,
  }
}
