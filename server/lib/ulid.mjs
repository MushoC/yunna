// 事件 ID：ULID 生成（单调 + 确定性两种）
//
// 职责：postEvent 用的单调 ULID（同毫秒随机段递增）与 adapter 幂等用的确定性 ULID（seed + ms → 固定 ID）；
// ULID_RE 是全 bus 唯一一份 ULID 形状正则（claims / schema 共用）。
// Invariant: lexicographic order = chronological order; deterministic ULID ensures idempotent ingestion.
// 单调状态（lastMs / lastRandom）只在本模块，进程内全局一份。

import crypto from 'node:crypto'

export const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/

// event_id：ULID（Crockford base32，48bit 毫秒时间 + 80bit 随机），字典序 = 时间序。
// 单调性：同一毫秒内多次生成时沿用同一时间戳（M0 不保证同毫秒严格递增，见注释）。

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

function encodeBase32(value, length) {
  let out = ''
  for (let i = 0; i < length; i++) {
    out = CROCKFORD[Number(value % 32n)] + out
    value /= 32n
  }
  return out
}

let lastMs = 0
let lastRandom = 0n

export function ulid(now = Date.now()) {
  // 单调性：同毫秒/时钟回拨时随机段递增（标准 ULID monotonic 变体），
  // 保证字典序 = 生成序。溢出（同毫秒 >2^80 次）实践中不可能，直接换随机段。
  const ms = Math.max(now, lastMs)
  let random
  if (ms === lastMs && lastRandom > 0n) {
    random = lastRandom + 1n
    if (random >= (1n << 80n)) random = randomUint80()
  } else {
    random = randomUint80()
  }
  lastMs = ms
  lastRandom = random
  return encodeBase32(BigInt(ms), 10) + encodeBase32(random, 16)
}

function randomUint80() {
  const bytes = crypto.randomBytes(10)
  let value = 0n
  for (const b of bytes) value = value * 256n + BigInt(b)
  return value
}

const ULID_MAX_TIME_MS = 2 ** 48 - 1

// 确定性 ULID：给 adapter 幂等使用——同样的 (seed, ms) 永远得到同样的 event_id。
// 随机段取自 sha256(seed) 的前 10 字节，仍是合法 ULID 形状。
// 时间段只有 48 bit：负数、小数、NaN / Infinity、超出 48 bit 的毫秒数先钳成 [0, 2^48-1] 的整数，不产出畸形 ID、不抛错
export function ulidDeterministic(seed, ms) {
  const digest = crypto.createHash('sha256').update(String(seed), 'utf8').digest()
  let value = 0n
  for (let i = 0; i < 10; i++) value = value * 256n + BigInt(digest[i])
  const timeMs = Number.isFinite(ms) ? Math.min(Math.max(Math.trunc(ms), 0), ULID_MAX_TIME_MS) : 0
  return encodeBase32(BigInt(timeMs), 10) + encodeBase32(value, 16)
}
