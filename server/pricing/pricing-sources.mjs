// 外部价目多源：models.dev、OpenRouter 的取价、缓存、查找，以及三源「共识」判定（LiteLLM 在 pricing-resolver.mjs）。
//
// Consensus pricing rules (requires >= 2 external sources agreeing within 2%):
//   - 只读公开价格 JSON（GitHub raw 与 OpenRouter 公开模型列表），请求不带任何本机数据；失败静默，缓存保留上一次
//   - 正式 est 仍只读 pricing.json；本模块只产出「共识价」，由 pricing-resolver 的自动采纳写入并留审计
//   - 共识 = 至少两源在 input / output（及双方都有时的 cache_read）上相对差 ≤ 2%，且其中至少一个是
//     LiteLLM 或 models.dev（OpenRouter 价是各托管商的转售价，常与官价不同，只能当佐证，不能自己撑起共识）
//   - 没有共识 → 不出价（保持 null），不拿单源数字顶替
//
// 数据来源（NOTICE 登记）：
//   - LiteLLM model_prices_and_context_window.json（MIT）
//   - models.dev 价目快照：取自 ccusage 仓库 rust/crates/ccusage-pricing-snapshots/src/models-dev-pricing.json（MIT，ryoppippi），
//     每日由其 CI 刷新；只读数据，未使用其代码
//   - OpenRouter https://openrouter.ai/api/v1/models（公开、免 key）

import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'
import { writeJsonAtomic } from '../lib/fs-atomic.mjs'
import { isUntrustedReadError, readUntrustedJson } from '../lib/untrusted-read.mjs'

export const MODELS_DEV_URL = 'https://raw.githubusercontent.com/ccusage/ccusage/main/rust/crates/ccusage-pricing-snapshots/src/models-dev-pricing.json'
export const OPENROUTER_URL = 'https://openrouter.ai/api/v1/models'
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000
export const AGREE_TOLERANCE = 0.02

// 共识里的优先级：同一共识簇内取值按这个顺序取第一个非空
export const SOURCE_PRIORITY = Object.freeze(['litellm', 'models_dev', 'openrouter'])
const CURATED = new Set(['litellm', 'models_dev'])

const PRICE_KEYS = ['input', 'output', 'cache_read', 'cache_create']

// ---------------------------------------------------------------- 取价

export function httpGetJson(url, { timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs, headers: { 'user-agent': 'yunna-pricing' } }, res => {
      if (res.statusCode !== 200) {
        res.resume()
        reject(new Error(`HTTP ${res.statusCode}`))
        return
      }
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch (error) {
          reject(new Error(`JSON 解析失败: ${error.message}`))
        }
      })
    })
    req.on('error', reject)
    req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')) })
  })
}

// 单源 HTTP 条件请求（2.0 PricingService 用）：带上次的 ETag / Last-Modified；304 时排空响应、0 字节正文、不解析 JSON。
// 返回 { status: 304 | 200, json?, etag, last_modified }；不支持校验头的源（OpenRouter）照常 200，etag / last_modified 为 null
export function httpGetConditional(url, { etag = null, lastModified = null, timeoutMs = 20_000 } = {}) {
  const headers = { 'user-agent': 'yunna-pricing' }
  if (etag) headers['if-none-match'] = etag
  if (lastModified) headers['if-modified-since'] = lastModified
  const client = url.startsWith('http:') ? http : https // 上游都是 https；http 只给本机测试服务器
  return new Promise((resolve, reject) => {
    let settled = false
    const done = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    const req = client.get(url, { timeout: timeoutMs, headers }, res => {
      const validators = {
        etag: typeof res.headers.etag === 'string' ? res.headers.etag : null,
        last_modified: typeof res.headers['last-modified'] === 'string' ? res.headers['last-modified'] : null,
      }
      if (res.statusCode === 304) {
        res.resume()
        done(resolve, { status: 304, ...validators })
        return
      }
      if (res.statusCode !== 200) {
        res.resume()
        done(reject, new Error(`HTTP ${res.statusCode}`))
        return
      }
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('error', err => done(reject, err))
      res.on('aborted', () => done(reject, new Error('响应中途断开')))
      res.on('end', () => {
        try {
          done(resolve, { status: 200, json: JSON.parse(Buffer.concat(chunks).toString('utf8')), ...validators })
        } catch (error) {
          done(reject, new Error(`JSON 解析失败: ${error.message}`))
        }
      })
    })
    req.on('error', err => done(reject, err))
    req.on('timeout', () => { req.destroy(); done(reject, new Error('请求超时')) })
  })
}

const cleanNumber = value => {
  const n = typeof value === 'string' ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null
}
// 每 token → 每百万 token；修浮点尾巴
const perMillion = value => {
  const n = cleanNumber(value)
  return n === null ? null : Math.round(n * 1e6 * 1e6) / 1e6
}

// models.dev：cost 已是 美元/百万 token
export function normalizeModelsDev(raw) {
  const out = {}
  for (const [key, entry] of Object.entries(raw ?? {})) {
    const cost = entry?.cost
    const input = cleanNumber(cost?.input)
    const output = cleanNumber(cost?.output)
    if (input === null || output === null) continue
    out[key] = { input, output, cache_read: cleanNumber(cost.cache_read), cache_create: cleanNumber(cost.cache_write) }
  }
  return out
}

// OpenRouter：pricing 是每 token 美元的字符串；:batch / ~别名 等变体不是标准价，跳过
export function normalizeOpenRouter(raw) {
  const out = {}
  for (const model of raw?.data ?? []) {
    const id = model?.id
    if (typeof id !== 'string' || id.includes(':') || id.startsWith('~')) continue
    const input = perMillion(model.pricing?.prompt)
    const output = perMillion(model.pricing?.completion)
    if (input === null || output === null) continue
    out[id] = {
      input,
      output,
      cache_read: perMillion(model.pricing?.input_cache_read),
      cache_create: perMillion(model.pricing?.input_cache_write),
    }
  }
  return out
}

const SOURCE_DEFS = Object.freeze({
  models_dev: { url: MODELS_DEV_URL, file: 'models-dev-cache.json', normalize: normalizeModelsDev },
  openrouter: { url: OPENROUTER_URL, file: 'openrouter-cache.json', normalize: normalizeOpenRouter },
})

function cachePath(context, source) {
  const dir = path.join(context.paths.runtime, 'pricing')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return path.join(dir, SOURCE_DEFS[source].file)
}

export function readSourceCache(context, source) {
  let raw = null
  try {
    raw = readUntrustedJson(cachePath(context, source)) ?? null
  } catch (error) {
    if (isUntrustedReadError(error)) console.warn(`[yunna] ${source} 价目缓存不可读，按无缓存处理: ${error.message}`)
  }
  if (!raw?._meta) return null
  const age = Date.now() - new Date(raw._meta.fetched_at).getTime()
  return age > CACHE_TTL_MS ? { ...raw, _stale: true } : raw
}

// 拉一个源并落缓存；失败返回 { ok:false }，不抛、不动旧缓存。fetchJson 可注入（测试零网络）
export async function refreshSourceCache(context, source, { fetchJson = httpGetJson } = {}) {
  const def = SOURCE_DEFS[source]
  try {
    const normalized = def.normalize(await fetchJson(def.url))
    const count = Object.keys(normalized).length
    if (count === 0) throw new Error('解析后没有任何型号（上游格式可能变了）')
    const payload = { _meta: { source: def.url, fetched_at: new Date().toISOString(), count }, ...normalized }
    writeJsonAtomic(cachePath(context, source), payload, { mkdir: false })
    return { ok: true, source, count, fetched_at: payload._meta.fetched_at }
  } catch (error) {
    return { ok: false, source, error: error.message }
  }
}

// ---------------------------------------------------------------- 查找

// 型号名归一：小写、点换横线（claude-opus-5.5 与 claude-opus-5-5 同名）
const norm = text => String(text).toLowerCase().replaceAll('.', '-')

// 直连厂商前缀：只认厂商自己发布的行，不认 novita / azure 等转售行
const DIRECT_VENDORS = Object.freeze(['anthropic', 'openai', 'google', 'gemini', 'vertex_ai', 'deepseek', 'moonshotai', 'moonshot', 'z-ai', 'zai', 'x-ai', 'xai', 'minimax'])

function metaKeys(cache) {
  return Object.keys(cache).filter(key => key !== '_meta')
}

// 精确键优先；其次「直连厂商/型号」按归一名匹配；返回 { key, price } 或 null
export function findDirect(cache, modelId, { vendorsOnly = true } = {}) {
  if (!cache) return null
  const want = norm(modelId)
  if (cache[modelId] && modelId !== '_meta') return { key: modelId, price: cache[modelId] }
  for (const key of metaKeys(cache)) {
    const slash = key.indexOf('/')
    if (slash < 0) continue
    const vendor = key.slice(0, slash)
    if (vendorsOnly && !DIRECT_VENDORS.includes(vendor)) continue
    if (norm(key.slice(slash + 1)) === want) return { key, price: cache[key] }
  }
  return null
}

// ---------------------------------------------------------------- 共识

// 能参与比较的单价：有限非负数。null / undefined / 字符串 / NaN 都不算——JS 会把 null 当 0 算，
// 「LiteLLM 有型号条目但没单价」+「另一源标 0 价」就会被当成两源一致，单源 0 价混成共识价
const isPrice = value => typeof value === 'number' && Number.isFinite(value) && value >= 0
const hasCorePrice = price => isPrice(price?.input) && isPrice(price?.output)
const close = (a, b) => isPrice(a) && isPrice(b) && Math.abs(a - b) <= AGREE_TOLERANCE * Math.max(a, b)

// 两个源的价是否一致：input / output 必须近似相等；cache_read 只在两边都是「可靠源」（LiteLLM / models.dev）时才比较
// ——OpenRouter 的缓存价是托管商口径，不拿它否决一致
function agree(a, b, bothCurated) {
  if (!close(a.input, b.input) || !close(a.output, b.output)) return false
  if (bothCurated && isPrice(a.cache_read) && isPrice(b.cache_read) && !close(a.cache_read, b.cache_read)) return false
  return true
}

// found: { litellm?: {key, price}, models_dev?: {...}, openrouter?: {...} }
// 返回 { price, sources:[...], keys:{源:键} } 或 null（没有共识）。
// 价格字段取值：input / output 取簇内优先级最高者；cache_read / cache_create 只取簇内的可靠源（LiteLLM / models.dev），
// 两个以上数值且不一致 → null，只有一个数值直接用——OpenRouter 只参与 input / output 的一致性判定，不提供缓存价。
// input / output 不是有效数值的源不参与共识（不算进「至少两源」）
export function consensusPrice(found) {
  const present = SOURCE_PRIORITY.filter(source => hasCorePrice(found[source]?.price))
  let best = null
  for (const anchor of present) {
    const cluster = present.filter(other => other === anchor || agree(found[anchor].price, found[other].price, CURATED.has(anchor) && CURATED.has(other)))
    if (cluster.length < 2 || !cluster.some(source => CURATED.has(source))) continue
    if (!best || cluster.length > best.length) best = cluster
  }
  if (!best) return null
  const price = {}
  for (const field of PRICE_KEYS) {
    const isCache = field === 'cache_create' || field === 'cache_read'
    const values = best.filter(source => !isCache || CURATED.has(source))
      .map(source => found[source].price[field]).filter(isPrice)
    if (isCache) {
      price[field] = values.length && values.every(value => close(value, values[0])) ? values[0] : null
    } else {
      price[field] = values[0] ?? null
    }
  }
  return { price, sources: best, keys: Object.fromEntries(best.map(source => [source, found[source].key])) }
}
