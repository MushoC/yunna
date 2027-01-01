// Lossless path-dictionary + Node 24 native Zstd column packer for trace_events.
// Keeps SQL-indexed scalar keys in narrow plaintext `attrs_json` while packing full `attrs_json`
// and repetitive `raw_ref_json` file paths into compact Zstd BLOBs (`attrs_zst`, `raw_zst`).
// Hydrates back to the exact byte-for-byte original JSON strings on read/sync.

import zlib from 'node:zlib'
import { fail } from './errors.mjs'

const TOKEN_PREFIX = '\u0001'
const TOKEN_SUFFIX = '\u0002'
const ESCAPED_TOKEN_MARKER = '\\u0001'
const ESCAPED_TOKEN_RE = /\\u0001(\d+)\\u0002/g

// Exempt low-volume event families whose full JSON body is queried directly via SQLite json_extract / LIKE.
const EXEMPT_SOURCE_KINDS = new Set(['archive_import', 'fleet', 'plugin', 'desk_core'])
const EXEMPT_KINDS = new Set(['chat.compact', 'session.topic.linked'])

// Scalar keys accessed by SQLite partial indexes or SQL projections (host-db, host-db-queries, fleet, session-handoff).
const SQL_INDEXED_ATTR_KEYS = [
  'message_id',
  'request_id',
  'run_id',
  'usage_kind',
  'tokens_before',
  'agent_id',
  'git_branch',
  'host_windows',
  'workload',
  'body',
  'usage_of',
  'is_error',
  'isError',
  'exit_code',
  'worktree',
  'worktree_path',
]

const MIN_PACK_CHARS = 72

function replaceExactStringValue(jsonText, targetStr, replacementToken) {
  if (typeof targetStr !== 'string' || targetStr.length < 16) return jsonText
  const encodedTarget = JSON.stringify(targetStr)
  if (!jsonText.includes(encodedTarget)) return jsonText
  const encodedToken = JSON.stringify(replacementToken)
  return jsonText.replaceAll(encodedTarget, encodedToken)
}

function rowHasUsage(ev) {
  return ev.tokens_in != null
    || ev.tokens_out != null
    || ev.tokens_cache_rd != null
    || ev.tokens_cache_wr != null
    || ev.cost_usd != null
}

/**
 * Pack `attrs_json` and `raw_ref_json` into compact columns using a path interning callback.
 * Preserves existing compressed BLOBs untouched so repeated compaction passes never overwrite already-packed columns.
 * @param {Record<string, any>} ev
 * @param {(filePath: string) => number | null} internPath
 */
export function packTraceColumns(ev, internPath) {
  const rawAttrs = typeof ev.attrs_json === 'string' ? ev.attrs_json : '{}'
  const rawRef = typeof ev.raw_ref_json === 'string' ? ev.raw_ref_json : null
  const existingAttrsZst = ev.attrs_zst instanceof Uint8Array && ev.attrs_zst.byteLength > 0 ? ev.attrs_zst : null
  const existingRawZst = ev.raw_zst instanceof Uint8Array && ev.raw_zst.byteLength > 0 ? ev.raw_zst : null

  const kindStr = String(ev.kind ?? '')
  const exempt = EXEMPT_SOURCE_KINDS.has(String(ev.source_kind ?? ''))
    || EXEMPT_KINDS.has(kindStr)
    || kindStr.startsWith('session.')

  let outAttrsJson = rawAttrs
  let outAttrsZst = existingAttrsZst
  let outRawRefJson = rawRef
  let outRawZst = existingRawZst

  if (
    !existingAttrsZst
    && !exempt
    && rawAttrs.length > MIN_PACK_CHARS
    && !rawAttrs.includes(TOKEN_PREFIX)
    && !rawAttrs.includes(ESCAPED_TOKEN_MARKER)
  ) {
    let parsed = null
    try {
      const p = JSON.parse(rawAttrs)
      if (p && typeof p === 'object' && !Array.isArray(p)) parsed = p
    } catch (err) {
      void err
    }
    if (parsed) {
      let templated = rawAttrs
      for (const pathKey of ['source_path', 'cwd']) {
        const val = parsed[pathKey]
        if (typeof val === 'string' && val.length >= 16) {
          const fid = internPath(val)
          if (Number.isSafeInteger(fid) && fid > 0) {
            templated = replaceExactStringValue(templated, val, `${TOKEN_PREFIX}${fid}${TOKEN_SUFFIX}`)
          }
        }
      }
      const compressed = zlib.zstdCompressSync(Buffer.from(templated, 'utf8'))
      const hotObj = {}
      let hasHot = false
      for (const k of SQL_INDEXED_ATTR_KEYS) {
        if (parsed[k] !== undefined) {
          hotObj[k] = parsed[k]
          hasHot = true
        }
      }
      if (typeof parsed.source_path === 'string' && /ssh-|[\\/](?:subagents|workflows)[\\/]/i.test(parsed.source_path)) {
        hotObj.source_path = parsed.source_path
        hasHot = true
      }
      // Preserve event-level `cwd` on usage rows lacking `project_id` so multi-directory sessions attribute spend accurately.
      if ((!ev.session_id || (!ev.project_id && rowHasUsage(ev))) && typeof parsed.cwd === 'string' && parsed.cwd) {
        hotObj.cwd = parsed.cwd
        hasHot = true
      }
      const narrowJson = hasHot ? JSON.stringify(hotObj) : '{}'
      const narrowBytes = Buffer.byteLength(narrowJson, 'utf8')
      if (compressed.byteLength + narrowBytes + 12 < Buffer.byteLength(rawAttrs, 'utf8')) {
        outAttrsJson = narrowJson
        outAttrsZst = compressed
      }
    }
  }

  if (
    !existingRawZst
    && rawRef
    && rawRef.length > 32
    && !rawRef.includes('"agy_db"')
    && !rawRef.includes(TOKEN_PREFIX)
    && !rawRef.includes(ESCAPED_TOKEN_MARKER)
  ) {
    let parsedRef = null
    try {
      const p = JSON.parse(rawRef)
      if (p && typeof p === 'object' && !Array.isArray(p)) parsedRef = p
    } catch (err) {
      void err
    }
    let templatedRef = rawRef
    if (parsedRef && typeof parsedRef.path === 'string' && parsedRef.path.length >= 16) {
      const fid = internPath(parsedRef.path)
      if (Number.isSafeInteger(fid) && fid > 0) {
        templatedRef = replaceExactStringValue(templatedRef, parsedRef.path, `${TOKEN_PREFIX}${fid}${TOKEN_SUFFIX}`)
      }
    }
    const compressedRef = zlib.zstdCompressSync(Buffer.from(templatedRef, 'utf8'))
    if (compressedRef.byteLength + 8 < Buffer.byteLength(rawRef, 'utf8')) {
      outRawRefJson = null
      outRawZst = compressedRef
    }
  }

  return {
    attrs_json: outAttrsJson,
    raw_ref_json: outRawRefJson,
    attrs_zst: outAttrsZst,
    raw_zst: outRawZst,
  }
}

function restoreTokens(text, resolvePathById, strict) {
  if (!text.includes(ESCAPED_TOKEN_MARKER)) return text
  return text.replace(ESCAPED_TOKEN_RE, (full, rawId) => {
    const resolved = resolvePathById(Number(rawId))
    if (typeof resolved !== 'string') {
      if (strict) fail('YUNNA_CODEC_MISSING_PATH', `路径字典缺少 file_id=${rawId}，拒绝降级覆盖`)
      return full
    }
    return JSON.stringify(resolved).slice(1, -1)
  })
}

/**
 * Hydrate a database row back to its full lossless `attrs_json` and `raw_ref_json`, stripping internal BLOB columns.
 * When `strict: true` (used by cold archive export & delta sync), throws on decompression or missing dictionary entries.
 * @param {Record<string, any> | null | undefined} row
 * @param {(fileId: number) => string | null} resolvePathById
 * @param {{ strict?: boolean }} [opts]
 * @returns {any}
 */
export function hydrateTraceRow(row, resolvePathById, { strict = false } = {}) {
  if (!row || typeof row !== 'object') return row
  const hasAttrsZst = row.attrs_zst instanceof Uint8Array && row.attrs_zst.byteLength > 0
  const hasRawZst = row.raw_zst instanceof Uint8Array && row.raw_zst.byteLength > 0
  if (!hasAttrsZst && !hasRawZst && !('attrs_zst' in row) && !('raw_zst' in row)) {
    return row
  }
  const out = { ...row }
  if (hasAttrsZst) {
    try {
      const decompressed = zlib.zstdDecompressSync(out.attrs_zst).toString('utf8')
      out.attrs_json = restoreTokens(decompressed, resolvePathById, strict)
    } catch (err) {
      if (strict) {
        if (err && typeof err === 'object' && 'code' in err && String(err.code).startsWith('YUNNA_')) throw err
        fail('YUNNA_CODEC_CORRUPT', `解压 attrs_zst 失败：${err instanceof Error ? err.message : String(err)}`)
      }
      console.warn(`[yunna-codec] attrs_zst decompress fallback: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (hasRawZst) {
    try {
      const decompressed = zlib.zstdDecompressSync(out.raw_zst).toString('utf8')
      out.raw_ref_json = restoreTokens(decompressed, resolvePathById, strict)
    } catch (err) {
      if (strict) {
        if (err && typeof err === 'object' && 'code' in err && String(err.code).startsWith('YUNNA_')) throw err
        fail('YUNNA_CODEC_CORRUPT', `解压 raw_zst 失败：${err instanceof Error ? err.message : String(err)}`)
      }
      console.warn(`[yunna-codec] raw_zst decompress fallback: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  delete out.attrs_zst
  delete out.raw_zst
  return out
}
