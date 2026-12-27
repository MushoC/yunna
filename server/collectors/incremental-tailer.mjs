// 跨平台增量文件追踪器（BigInt dev:ino + byte_offset + 复用 64KB Buffer + 去抖 fs.watch）
//
// 职责：
//   1. 按 (collector_id, source_path) 从 host.db 的 collector_cursors 恢复字节偏移与极简解析态；路径没有游标时按文件标识找回
//      （文件被挪了位置）；
//   2. 使用 BigInt(dev:ino) 检测文件轮转、size < 偏移检测截断；另对已消费前缀存指纹（head_hash，格式
//      `v3:<头尾各 512B 摘要>:<64 KiB 定长块链摘要>:<尾部残块摘要>`），同 inode 截断后重写（等长或更长）、
//      FAT32/网络盘 ino=0 的静默轮转都靠指纹变化识别：等长 + mtime 变或前缀 ≤ 64 KiB 时全前缀复核（任意偏移改 1 字节即检出），
//      大文件正常追加只复核头尾 1 KB；追加后块链从上次整块边界续算，读量 O(新增字节 + < 64 KiB)；
//   3. 复用固定 64 KB Buffer 逐块异步读取新增字节，只消费完整换行符之前的行，不缓存正文、不持长写锁；
//   4. 提供基于 fs.watch({ recursive: true }) 的去抖目录监听封装，回调内零 I/O，防监听风暴；
//   5. .zst 压缩文件（Codex 把归档久了的会话压成 .jsonl.zst）整份解压着读：行的位置按解压后的字节算，没变过就不再读；
//      解压出来的字节数有上限，超了就停手报错、不记游标。
//
// 不变量：
//   - 严禁在热路径使用同步 readFileSync/statSync；严禁打开 FIFO 等非普通文件；
//   - parser_state_json 硬限 2 KB，绝不允许把消息正文塞进游标状态；
//   - 消费半截行（无末尾 \n）时不前推 byte_offset，等写入端落完换行再安全读取。

import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream'
import zlib from 'node:zlib'
import { fail } from '../lib/errors.mjs'

export const TAILER_CHUNK_BYTES = 64 * 1024 // 固定 64 KB 复用读缓冲，取代 4 MB 临时大 Buffer
const HEAD_HASH_BYTES = 512 // 已消费前缀指纹的头 / 尾窗口各 512 B（大文件追加时的 O(1) 快速复核）
const FP_BLOCK_BYTES = 64 * 1024 // 前缀块链指纹的定长块（与读缓冲同大）
const FP_VERSION = 'v3'
const FP_CHAIN_SEED = '0'.repeat(64) // 块链起点（尚无完整块时的链值）
const MAX_LINE_BYTES = 8 * 1024 * 1024 // 单行防 OOM 上限（8 MB）
// Hard cap on decompressed bytes per .zst archive (1 GiB) to guard against decompression bombs.
export const DEFAULT_MAX_DECOMPRESSED_BYTES = 1024 * 1024 * 1024
const MAX_PARSER_STATE_BYTES = 2 * 1024 // 游标增量状态硬上限（2 KB），严禁存正文
export const DEFAULT_DEBOUNCE_MS = 500 // fs.watch 脏路径合并去抖窗口（ms）
const MAX_DIRTY_PATHS = 4_096 // 脏路径集合上限，防构建/批改触发监听风暴
const MAX_OPEN_LOGS = 64 // 每个目录最多直接监听最近活动的 64 个日志文件，限制打开的文件数
const MAX_FILES_PER_FLUSH = 16 // 单轮去抖最多处理的脏文件数
const YIELD_BUDGET_MS = 10 // 单批耗时超过 10 ms 即 setImmediate 让出事件循环
const NEWLINE_BYTE = 0x0a
const CR_BYTE = 0x0d
const isCompressedPath = filePath => filePath.endsWith('.zst')

/** 跨平台规范化文件路径为正斜杠形式，保证 collector_cursors 主键一致。 */
export function normalizeSourcePath(filePath) {
  return path.resolve(String(filePath)).replace(/\\/g, '/')
}

/** 从 BigInt stat 提取跨平台文件身份标识 `<dev>:<ino>`。 */
export function formatFileIdentity(statBigInt) {
  return `${statBigInt.dev}:${statBigInt.ino}`
}

function parseStateSafe(rawJson) {
  if (typeof rawJson !== 'string' || !rawJson) return {}
  try {
    const parsed = JSON.parse(rawJson)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (error) {
    fail('DESK_CURSOR_STATE_CORRUPT', `collector_cursors.parser_state_json 损坏：${error.message}`, { cause: error })
  }
}

function serializeParserState(state) {
  const json = JSON.stringify(state ?? {})
  if (Buffer.byteLength(json, 'utf8') > MAX_PARSER_STATE_BYTES) {
    fail(
      'DESK_CURSOR_STATE_TOO_LARGE',
      `parser_state_json 超过 ${MAX_PARSER_STATE_BYTES} B 上限，禁止将消息正文写入游标`,
      { limit: MAX_PARSER_STATE_BYTES, actual: Buffer.byteLength(json, 'utf8') },
    )
  }
  return json
}

// 已消费前缀 [0, prefixBytes) 的头窗口 + 尾窗口摘要（前缀不超 1 KB 时即全量）
async function computeEdgeHash(fh, prefixBytes) {
  const h = crypto.createHash('sha256')
  const headLen = Math.min(prefixBytes, HEAD_HASH_BYTES)
  const tailStart = Math.max(headLen, prefixBytes - HEAD_HASH_BYTES)
  const buf = Buffer.allocUnsafe(HEAD_HASH_BYTES)
  for (const [start, len] of [[0, headLen], [tailStart, prefixBytes - tailStart]]) {
    if (len <= 0) continue
    const { bytesRead } = await fh.read(buf, 0, len, start)
    h.update(buf.subarray(0, bytesRead))
  }
  return h.digest('hex')
}

function parseFingerprint(raw) {
  if (typeof raw !== 'string') return null
  const parts = raw.split(':')
  if (parts.length !== 4 || parts[0] !== FP_VERSION) return null
  return { edge: parts[1], chain: parts[2], partial: parts[3] }
}

/**
 * 已消费前缀 [0, prefixBytes) 的完整指纹（只依赖已读过的字节，文件继续追加不改变它）：
 * chain = 对每个完整 64 KiB 块依次 sha256(prevChain || block)；partial = 尾部残块 sha256；edge = 头尾 512B 摘要。
 * 传 resume（上次的链值与其整块边界）时只从该边界续读，正常追加 O(delta)；不传则从 0 全量流式重算。
 */
async function computePrefixFingerprint(fh, prefixBytes, resume = null) {
  if (!(prefixBytes > 0)) return null
  let chain = resume ? resume.chain : FP_CHAIN_SEED
  let pos = resume ? resume.fullEnd : 0
  const buf = Buffer.allocUnsafe(FP_BLOCK_BYTES)
  let partial = null
  while (partial === null) {
    const len = Math.min(FP_BLOCK_BYTES, prefixBytes - pos)
    let filled = 0
    while (filled < len) {
      const { bytesRead } = await fh.read(buf, filled, len - filled, pos + filled)
      if (bytesRead <= 0) break
      filled += bytesRead
    }
    const block = buf.subarray(0, filled)
    if (filled === FP_BLOCK_BYTES) {
      chain = crypto.createHash('sha256').update(Buffer.from(chain, 'hex')).update(block).digest('hex')
      pos += FP_BLOCK_BYTES
      if (pos >= prefixBytes) partial = crypto.createHash('sha256').digest('hex')
    } else {
      partial = crypto.createHash('sha256').update(block).digest('hex')
    }
  }
  const edge = await computeEdgeHash(fh, prefixBytes)
  return `${FP_VERSION}:${edge}:${chain}:${partial}`
}

const fullBlocksEnd = (bytes) => Math.floor(bytes / FP_BLOCK_BYTES) * FP_BLOCK_BYTES

function decodeLineBytes(buf, start, end) {
  const trimEnd = end > start && buf[end - 1] === CR_BYTE ? end - 1 : end
  return buf.toString('utf8', start, trimEnd)
}

// 普通文件 [start, end) 的字节，一块一块给；每块都落在同一个读缓冲里，用的人要在取下一块之前用完
async function* readFileChunks(fh, start, end, buf) {
  let offset = start
  while (offset < end) {
    const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, end - offset), offset)
    if (bytesRead <= 0) return
    offset += bytesRead
    yield buf.subarray(0, bytesRead)
  }
}

// 压缩文件解压后的字节，从头一块一块给。读文件或解压出错（内容不是 zstd、压缩文件只写了一半）、解压出来的字节超过 maxBytes
// 时错误从调用方的 for await 里抛出来。超限那一块不交给调用方：它前面的行已经交出去了，调用方不记游标，下次从头再读。
// 流不用另外收：for await 中途退出（这里超限、调用方自己抛错）会销毁解压流，pipeline 跟着销毁读取流
async function* readDecompressedChunks(fh, chunkBytes, maxBytes, filePath) {
  const decompressed = pipeline(fh.createReadStream({ autoClose: false }), zlib.createZstdDecompress({ chunkSize: chunkBytes }), () => {})
  let totalBytes = 0
  let lastByte = NEWLINE_BYTE
  for await (const chunk of decompressed) {
    totalBytes += chunk.length
    if (totalBytes > maxBytes) {
      fail(
        'DESK_TAILER_DECOMPRESSED_TOO_LARGE',
        `压缩文件解压后超过 ${maxBytes} 字节上限，停止读取：${filePath}`,
        { filePath, limit: maxBytes },
      )
    }
    if (chunk.length > 0) lastByte = chunk[chunk.length - 1]
    yield chunk
  }
  // 压缩文件不会再追加：结尾没有换行的最后一行也已写完，补一个换行把它交出去，否则它永远等不到换行、永久漏采
  if (lastByte !== NEWLINE_BYTE) yield Buffer.from([NEWLINE_BYTE])
}

/** 跨平台增量行读取器：按调用独立 64 KB Buffer + 同路径串行化，持久化游标至 host.db。 */
export class IncrementalFileTailer {
  #hostDb
  #collectorId
  #chunkBytes
  #maxLineBytes
  #maxDecompressedBytes
  #inflightByPath = new Map()

  constructor({
    hostDb = undefined,
    collectorId = undefined,
    chunkBytes = TAILER_CHUNK_BYTES,
    maxLineBytes = MAX_LINE_BYTES,
    maxDecompressedBytes = DEFAULT_MAX_DECOMPRESSED_BYTES,
  } = {}) {
    if (!hostDb || typeof hostDb.getCollectorCursor !== 'function') {
      fail('DESK_TAILER_INVALID', 'IncrementalFileTailer 需要有效的 hostDb 实例')
    }
    if (!collectorId || typeof collectorId !== 'string') {
      fail('DESK_TAILER_INVALID', 'IncrementalFileTailer 需要非空 collectorId')
    }
    const clampedChunk = Math.max(1024, Math.min(Math.trunc(chunkBytes), TAILER_CHUNK_BYTES))
    this.#hostDb = hostDb
    this.#collectorId = collectorId
    this.#chunkBytes = clampedChunk
    this.#maxLineBytes = Math.trunc(maxLineBytes)
    this.#maxDecompressedBytes = Math.trunc(maxDecompressedBytes)
  }

  /** 返回每次读取的块缓冲大小（字节），供测试断言固定 64 KB 内存预算。 */
  get chunkBytes() {
    return this.#chunkBytes
  }

  /**
   * 增量追踪单个文件（同 sourcePath 并发调用自动串行化，每次调用使用独立读缓冲）：
   * - 文件不存在（ENOENT/ENOTDIR）返回 status='missing'；
   * - 非普通文件（如 FIFO）直接拒绝；
   * - 检测文件轮转（dev:ino 变更或 head_hash 变更）与截断（size < byte_offset），自动归零重读；
   * - 逐行回调 onLine(line, meta)；传 onCommit(cursor, persistCursor) 或 commitCursor=false 时由调用方在事务内原子提交游标；
   * - 超过上限的行整行跳过，位置交给 onOversizedLine(meta)（meta 同 onLine，另带 maxLineBytes），由调用方决定怎么留痕；
   * - .zst 压缩文件整份解压着读（meta 和游标里的位置都按解压后的字节算），读过且文件没变返回 status='unchanged'；
   *   解压出来的字节超过 maxDecompressedBytes（缺省用构造时给的）抛 DESK_TAILER_DECOMPRESSED_TOO_LARGE，不记游标。
   */
  tailFile(filePath, opts = {}) {
    const normalizedPath = normalizeSourcePath(filePath)
    const prev = this.#inflightByPath.get(normalizedPath) ?? Promise.resolve()
    const run = prev.then(() => this.#tailFileUnlocked(filePath, normalizedPath, opts))
    const sentinel = run.then(() => {}, () => {}).finally(() => {
      if (this.#inflightByPath.get(normalizedPath) === sentinel) {
        this.#inflightByPath.delete(normalizedPath)
      }
    })
    this.#inflightByPath.set(normalizedPath, sentinel)
    return run
  }

  /** 等待所有在途文件增量读取收尾（停服关库前调用，防读写竞态）。 */
  async drain() {
    while (this.#inflightByPath.size > 0) {
      await Promise.allSettled([...this.#inflightByPath.values()])
    }
  }

  async #tailFileUnlocked(
    filePath,
    normalizedPath,
    {
      onLine = null,
      onOversizedLine = null,
      collectLines = !onLine,
      nowMs = Date.now(),
      commitCursor = true,
      onCommit = null,
      maxDecompressedBytes = this.#maxDecompressedBytes,
    } = {},
  ) {
    let st
    try {
      st = await fsp.stat(filePath, { bigint: true })
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        return {
          status: 'missing',
          sourcePath: normalizedPath,
          fileIdentity: null,
          rotated: false,
          truncated: false,
          bytesRead: 0,
          linesRead: 0,
          byteOffset: 0,
          lineNo: 0,
          lines: collectLines ? [] : undefined,
        }
      }
      throw error
    }

    if (!st.isFile()) {
      fail('DESK_TAILER_NON_REGULAR', `拒绝增量读取非普通文件：${filePath}`, { filePath })
    }

    const fileIdentity = formatFileIdentity(st)
    const hasStableIno = st.ino !== 0n
    const fileSize = Number(st.size)
    const mtimeMs = Number(st.mtimeMs)
    // 压缩文件是写完才出现的整份文件，不会追加：没有「接着读」，只分读过没变和整份重读。
    // 游标里 byte_offset 是解压后读到的位置、file_size 是压缩文件在盘上的大小，两者不可比，所以不走下面按偏移判截断和前缀指纹那一套
    const compressed = isCompressedPath(normalizedPath)
    const ownCursor = this.#hostDb.getCollectorCursor(this.#collectorId, normalizedPath)
    // 这个路径没有游标、文件标识却见过：同一个文件被挪了位置（Codex 归档就是把会话文件挪进 archived_sessions），接着原来的进度读。
    // 文件标识会被别的文件重用，所以找回来的游标要先证明是同一个文件：只认带前缀指纹的，下面不走快速路径、整段重算指纹来比，
    // 对不上就从头读。压缩文件整份读，不找；ino=0 的文件系统没有可靠的文件标识，也不找。
    const movedCursor = !ownCursor && hasStableIno && !compressed
      ? this.#hostDb.getCollectorCursorByFile(this.#collectorId, fileIdentity)
      : null
    const moved = Boolean(movedCursor && parseFingerprint(movedCursor.head_hash))
    const cursor = ownCursor ?? (moved ? movedCursor : null)

    let rotated = false
    let truncated = false
    let headHash = cursor?.head_hash ?? null
    const storedFp = cursor ? parseFingerprint(cursor.head_hash) : null
    let unchanged
    if (compressed) {
      unchanged = Boolean(cursor) && cursor.file_identity === fileIdentity && cursor.file_size === fileSize && cursor.mtime_ms === mtimeMs
    } else {
      if (cursor && cursor.file_identity !== fileIdentity) {
        rotated = true
      } else if (cursor && fileSize < cursor.byte_offset) {
        truncated = true
      }
      // 稳态快速路径：有稳定 inode、未轮转未截断、大小与 mtime 都没变、且已有 v3 指纹（或尚未消费任何字节）时零 open/read；
      // 旧游标（无指纹 / 旧格式指纹）不走快路径，进下面慢路径补存指纹
      unchanged = Boolean(cursor) && !moved && hasStableIno && !rotated && !truncated && fileSize === cursor.byte_offset && mtimeMs === cursor.mtime_ms
        && Boolean(storedFp || cursor.byte_offset === 0)
    }

    if (unchanged) {
      return {
        status: 'unchanged',
        sourcePath: normalizedPath,
        fileIdentity,
        rotated: false,
        truncated: false,
        bytesRead: 0,
        linesRead: 0,
        byteOffset: cursor.byte_offset,
        lineNo: cursor.line_no,
        parserState: parseStateSafe(cursor.parser_state_json),
        lines: collectLines ? [] : undefined,
      }
    }

    const fh = await fsp.open(filePath, fs.constants.O_RDONLY)
    try {
      // 复核已消费前缀指纹：变了说明被重写（同 inode 判截断、ino=0 判轮转），从 0 重读。
      // - 等长且 mtime 变、或前缀 ≤ 64 KiB、或游标是按文件标识找回来的：全前缀块链复核，头 / 中 / 尾任意偏移改 1 字节都能检出；
      // - 前缀 > 64 KiB 的正常追加（及 ino=0 大小与 mtime 都没变的轮询）：只复核头尾 512B，避免追加退化为 O(N^2)；
      // - 旧游标没有可比的 v3 指纹：大小或 mtime 一变就无从证明前缀没被改，保守按截断从 0 重读（采集端按确定性
      //   event_id 幂等，重读不重复入账）；大小与 mtime 都没变则不打扰，仅补存指纹
      if (!compressed && cursor && !rotated && !truncated && cursor.byte_offset > 0) {
        let intact
        if (!storedFp) {
          intact = fileSize === cursor.byte_offset && mtimeMs === cursor.mtime_ms
        } else if (moved || cursor.byte_offset <= FP_BLOCK_BYTES || (fileSize === cursor.byte_offset && mtimeMs !== cursor.mtime_ms)) {
          intact = (await computePrefixFingerprint(fh, cursor.byte_offset)) === cursor.head_hash
        } else {
          intact = (await computeEdgeHash(fh, cursor.byte_offset)) === storedFp.edge
        }
        if (!intact) {
          if (hasStableIno || !storedFp) truncated = true
          else rotated = true
        }
      }
      // 只是 mtime 变了、大小与指纹都没变：只刷新游标的 mtime_ms，按 unchanged 返回
      const touchedOnly = !compressed && Boolean(cursor) && !rotated && !truncated && fileSize === cursor.byte_offset

      const reset = compressed || !cursor || rotated || truncated
      const offset = reset ? 0 : cursor.byte_offset
      let lineNo = reset ? 0 : cursor.line_no
      const parserState = reset ? {} : parseStateSafe(cursor.parser_state_json)

      let consumedOffset = offset
      let currentLineStartOffset = offset
      let pendingParts = []
      let pendingBytes = 0
      let linesRead = 0
      let bytesReadTotal = 0
      // Skip oversized single lines cleanly so one huge log entry never stalls the cursor forever.
      let oversized = false
      let oversizedLines = 0
      const lines = collectLines ? [] : undefined

      // 当前这一行的位置（行号已经加过 1）；采到的行和跳过的行用同一个形状
      const lineMetaOf = (byteLength) => ({
        lineNo,
        byteOffset: currentLineStartOffset,
        byteLength,
        fileIdentity,
        sourcePath: normalizedPath,
        parserState,
        rawRef: {
          file_id: fileIdentity,
          path: normalizedPath,
          byte_offset: currentLineStartOffset,
          byte_len: byteLength,
        },
      })

      const chunks = compressed
        ? readDecompressedChunks(fh, this.#chunkBytes, maxDecompressedBytes, filePath)
        : readFileChunks(fh, offset, fileSize, Buffer.allocUnsafe(this.#chunkBytes))
      for await (const chunkBuf of chunks) {
        const bytesRead = chunkBuf.length
        let chunkPos = 0
        while (chunkPos < bytesRead) {
          const nlIdx = chunkBuf.indexOf(NEWLINE_BYTE, chunkPos)
          if (nlIdx === -1) {
            // 尚未遇到换行符：暂存当前未完行字节片，若后续没有 \n 不会前推 consumedOffset
            const sliceLen = bytesRead - chunkPos
            pendingBytes += sliceLen
            if (oversized || pendingBytes > this.#maxLineBytes) {
              // 不再攒内存，只数字节，等读到换行
              oversized = true
              pendingParts = []
            } else {
              pendingParts.push(Buffer.from(chunkBuf.subarray(chunkPos, bytesRead)))
            }
            chunkPos = bytesRead
            break
          }

          let lineText
          const lineByteLen = pendingBytes + (nlIdx - chunkPos) + 1
          // 是否超长只看整行字节数（不含换行符），不看换行符落在哪个读块：同一份文件不管从哪里起读，采到的行都一样
          if (oversized || lineByteLen - 1 > this.#maxLineBytes) {
            oversized = false
            oversizedLines += 1
            pendingParts = []
            pendingBytes = 0
            lineNo += 1
            if (onOversizedLine) await onOversizedLine({ ...lineMetaOf(lineByteLen), maxLineBytes: this.#maxLineBytes })
            consumedOffset = currentLineStartOffset + lineByteLen
            currentLineStartOffset = consumedOffset
            chunkPos = nlIdx + 1
            continue
          }
          if (pendingParts.length === 0) {
            lineText = decodeLineBytes(chunkBuf, chunkPos, nlIdx)
          } else {
            if (nlIdx > chunkPos) {
              pendingParts.push(chunkBuf.subarray(chunkPos, nlIdx))
            }
            const joined = Buffer.concat(pendingParts, pendingBytes + (nlIdx - chunkPos))
            lineText = decodeLineBytes(joined, 0, joined.length)
            pendingParts = []
            pendingBytes = 0
          }

          lineNo += 1
          linesRead += 1
          const meta = lineMetaOf(lineByteLen)
          if (onLine) await onLine(lineText, meta)
          if (collectLines) lines.push({ text: lineText, ...meta })

          consumedOffset = currentLineStartOffset + lineByteLen
          currentLineStartOffset = consumedOffset
          chunkPos = nlIdx + 1
        }

        bytesReadTotal += bytesRead
      }

      // 前缀没变（续读未前进且指纹已复核）沿用；续读前进时从上次整块边界续算块链（O(delta)）；重置或旧游标补存时全量重算
      if (compressed) {
        headHash = null // 压缩文件变没变只看文件标识、大小和 mtime，不存前缀指纹
      } else if (reset || !storedFp) {
        headHash = await computePrefixFingerprint(fh, consumedOffset)
      } else if (consumedOffset !== cursor.byte_offset) {
        headHash = await computePrefixFingerprint(fh, consumedOffset, { chain: storedFp.chain, fullEnd: fullBlocksEnd(cursor.byte_offset) })
      }
      const parserStateJson = serializeParserState(parserState)
      const cursorRecord = {
        collector_id: this.#collectorId,
        source_path: normalizedPath,
        file_identity: fileIdentity,
        byte_offset: consumedOffset,
        row_watermark: null,
        line_no: lineNo,
        mtime_ms: mtimeMs,
        file_size: fileSize,
        head_hash: headHash,
        parser_state_json: parserStateJson,
        updated_ms: nowMs,
      }
      const persistCursor = () => this.#hostDb.upsertCollectorCursor(cursorRecord)
      if (typeof onCommit === 'function') {
        await onCommit(cursorRecord, persistCursor)
      } else if (commitCursor !== false) {
        persistCursor()
      }

      return {
        status: rotated ? 'rotated' : (truncated ? 'truncated' : (touchedOnly ? 'unchanged' : 'ok')),
        sourcePath: normalizedPath,
        fileIdentity,
        rotated,
        truncated,
        bytesRead: bytesReadTotal,
        linesRead,
        oversizedLines,
        byteOffset: consumedOffset,
        lineNo,
        parserState,
        cursor: cursorRecord,
        commitCursor: persistCursor,
        lines,
      }
    } finally {
      await fh.close()
    }
  }
}

/**
 * 基于 fs.watch({ recursive: true }) 的去抖目录监听封装：
 * - watch 回调零文件 I/O，只记录脏路径（上限 4,096）；
 * - 按 debounceMs 节拍分批（最多 16 文件/批）异步调用 onFile(filePath)，超 10ms 让出事件循环；
 * - 脏路径集合满了（丢了后来的路径）或 fs.watch 报错时记 overflowed，下一个去抖窗口先调一次 onOverflow()
 *   让调用方整体补扫，防大流量 / 临时报错后静默永久丢事件；
 * - 定时器内捕获所有异常转发给 onError，绝不产生未处理异常；close() 彻底清理全部 watcher 与定时器。
 */
export function createDebouncedTailWatcher({
  dirs = [],
  onFile = undefined,
  filter = null,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  maxFilesPerFlush = MAX_FILES_PER_FLUSH,
  onError = null,
  onOverflow = null,
  watchFactory = fs.watch,
  recursive = true,
} = {}) {
  if (typeof onFile !== 'function') {
    fail('DESK_WATCHER_INVALID', 'createDebouncedTailWatcher 需要 onFile 回调')
  }

  const dirtyPaths = new Set()
  const openLogs = new Map()
  const watchers = []
  const watchedDirs = []
  let timer = null
  let flushing = false
  let closed = false
  let overflowed = false

  function reportError(error, contextPath = null) {
    if (typeof onError === 'function') {
      try {
        onError(error, contextPath)
      } catch (cbErr) {
        process.stderr.write(`[yunna-tailer] onError callback threw: ${cbErr?.message || cbErr}\n`)
      }
    }
  }

  function scheduleFlush() {
    if (closed || timer !== null || flushing || (dirtyPaths.size === 0 && !overflowed)) return
    timer = setTimeout(() => {
      timer = null
      flush().catch(error => reportError(error, null))
    }, debounceMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  function markDirty(filePath) {
    if (closed || !filePath) return
    const resolved = path.resolve(String(filePath))
    if (filter && !filter(resolved)) return
    if (dirtyPaths.size >= MAX_DIRTY_PATHS) {
      if (!dirtyPaths.has(resolved)) markOverflow()
      return
    }
    dirtyPaths.add(resolved)
    scheduleFlush()
  }

  // macOS 上目录事件可能等到写入方关闭文件才到。目录负责发现路径，文件负责持续追加，
  // 两者共用脏路径集合和增量游标。按真实修改时间保留活跃文件，避免热扫顺序挤掉新日志。
  function followFile(file, time = Date.now()) {
    if (closed || (filter && !filter(file))) return
    const current = openLogs.get(file)
    if (current) {
      current.time = Math.max(time, current.time)
      return
    }
    let oldest
    if (openLogs.size >= MAX_OPEN_LOGS) {
      for (const entry of openLogs.values()) if (!oldest || entry.time < oldest.time) oldest = entry
      if (oldest.time > time) return
    }
    try {
      const handle = watchFactory(file, { recursive: false, persistent: false }, type => {
        if (openLogs.get(file) !== entry) return
        if (type === 'rename') entry.close()
        else entry.time = Date.now()
        markDirty(file)
      })
      const entry = {
        time,
        close() {
          openLogs.delete(file)
          handle.close()
        },
      }
      oldest?.close()
      openLogs.set(file, entry)
      handle.on('error', error => {
        if (openLogs.get(file) !== entry) return
        entry.close()
        reportError(error, file)
      })
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') reportError(error, file)
    }
  }

  function markOverflow() {
    if (closed) return
    overflowed = true
    scheduleFlush()
  }

  async function flush() {
    if (closed || flushing || (dirtyPaths.size === 0 && !overflowed)) return 0
    flushing = true
    let processed = 0
    try {
      if (overflowed) {
        // 先清标记再回调：回调期间新的溢出会再排一次，不被这次吞掉
        overflowed = false
        if (typeof onOverflow === 'function') {
          try {
            await onOverflow()
          } catch (error) {
            reportError(error, null)
          }
        }
      }
      const batch = []
      for (const p of dirtyPaths) {
        batch.push(p)
        dirtyPaths.delete(p)
        if (batch.length >= maxFilesPerFlush) break
      }
      let sliceStart = Date.now()
      for (const targetPath of batch) {
        if (closed) break
        try {
          await onFile(targetPath)
        } catch (error) {
          reportError(error, targetPath)
        }
        processed += 1
        if (Date.now() - sliceStart >= YIELD_BUDGET_MS) {
          await new Promise(resolve => setImmediate(resolve))
          sliceStart = Date.now()
        }
      }
    } finally {
      flushing = false
      if (!closed && (dirtyPaths.size > 0 || overflowed)) {
        scheduleFlush()
      }
    }
    return processed
  }

  for (const dir of dirs) {
    if (!dir) continue
    const resolvedDir = path.resolve(String(dir))
    let watcher
    try {
      watcher = watchFactory(resolvedDir, { recursive }, (_eventType, filename) => {
        if (!filename) return
        const fullPath = path.join(resolvedDir, String(filename))
        markDirty(fullPath)
      })
    } catch (error) {
      reportError(error, resolvedDir)
      continue
    }
    if (watcher && typeof watcher.on === 'function') {
      watcher.on('error', (error) => {
        reportError(error, resolvedDir)
        markOverflow()
      })
    }
    watchers.push(watcher)
    watchedDirs.push(resolvedDir)
  }

  function close() {
    closed = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    dirtyPaths.clear()
    for (const entry of openLogs.values()) entry.close()
    for (const watcher of watchers) {
      try {
        watcher.close()
      } catch (closeErr) {
        if (closeErr?.code !== 'EBADF') {
          reportError(closeErr, null)
        }
      }
    }
    watchers.length = 0
  }

  function stats() {
    return {
      dirtyCount: dirtyPaths.size,
      overflowed,
      watchedDirs: [...watchedDirs],
      closed,
    }
  }

  return {
    markDirty,
    followFile,
    flush,
    close,
    stats,
  }
}
