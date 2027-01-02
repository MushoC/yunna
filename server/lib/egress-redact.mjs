// High-performance egress secret & credential redactor.
//
// Responsibilities:
//   1. Redacts API keys, private keys, JWTs, Bearer tokens, and sensitive JSON fields
//      before text leaves the local machine (e.g. MCP recall responses).
//   2. Copy-on-write JSON traversal with zero allocation on clean branches.
//   3. Skips verified base64 image payloads inside known media fields so image bytes
//      are not corrupted by pattern scans.

const DATA_IMAGE_URI_RE = /^data:image\/[a-z0-9.+-]{1,32};base64,/i
const MIN_MEDIA_BASE64_CHARS = 256
const PNG_HEAD = Buffer.from('89504e470d0a1a0a', 'hex')
const PNG_IEND = Buffer.from('0000000049454e44ae426082', 'hex')
const BASE64_PAYLOAD_RE = /^[A-Za-z0-9+/]+={0,2}$/

const REDACTED_SECRET = '[REDACTED_SECRET]'

const SECRET_KEY_NAMES = new Set([
  'token',
  'idtoken',
  'csrftoken',
  'antigravitycsrftoken',
  'xantigravitycsrftoken',
  'apikey',
  'apitoken',
  'accesstoken',
  'refreshtoken',
  'authtoken',
  'authorization',
  'bearer',
  'secret',
  'secretkey',
  'clientsecret',
  'privatekey',
  'password',
  'passwd',
  'dbpass',
  'synctoken',
  'cookie',
  'setcookie',
  'credentials',
  'credential',
  'accesskey',
  'awssecretaccesskey',
  'sessionkey',
])

// Text also carries environment assignments and serialized JSON. Match quoted values as a whole.
const FIELD = String.raw`\b(?:[a-z][\w-]{0,62}[-_])?(?:(?:csrf|access|refresh|auth|sync|id|api|session)[_-]?token|(?:api|access|session)[_-]?key|token|authorization|password|passwd|db[_-]?pass|credentials?|set-cookie|cookie|(?:client[_-]?|aws[_-]?)?secret(?:[_-]?(?:access[_-]?)?key)?)["']?\s*[:=]\s*`
const RULES = [
  { type: 'secret', field: true, re: /(\b(?:https?|socks(?:4a?|5h?)?):\/\/)(?!\[REDACTED_SECRET\]@)[^\s/?#"'<>]+(?=@)/gi },
  { type: 'secret', field: true, re: new RegExp(String.raw`(${FIELD}")(?!(?:\[REDACTED_SECRET\])")(?:(?:\\.|[^"\\\r\n])+)(?="|$)`, 'gim') },
  { type: 'secret', field: true, re: new RegExp(String.raw`(${FIELD}')(?!(?:\[REDACTED_SECRET\])')(?:\\.|[^'\\\r\n])+(?='|$)`, 'gim') },
  { type: 'secret', field: true, re: new RegExp(String.raw`(${FIELD})(?!\[REDACTED_SECRET\])(?:Bearer\s+|Basic\s+)?[^\s"',}\]]+`, 'gi') },
  { type: 'secret', field: true, re: /(--(?:password|passwd|token|api-key|secret)\s+)(?!\[REDACTED_SECRET\])[^\s"']+/gi },
  { type: 'email', re: /(?<![\w.+%-])[\w.+%-]{1,64}@[\w-]+(?:\.[\w-]+)+\b/gi },
  { type: 'secret', re: /\bya29\.[\w.-]+/g },
  { type: 'secret', re: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g },
  { type: 'secret', re: /\bsk-(?:proj-|ant-[a-z0-9_-]*-)?[A-Za-z0-9_-]{20,}\b/g },
  { type: 'secret', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { type: 'secret', re: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  { type: 'secret', re: /\bnpm_[A-Za-z0-9]{20,}\b/g },
  { type: 'secret', re: /\bglpat-[A-Za-z0-9_-]{16,}\b/g },
  { type: 'secret', re: /\bhf_[A-Za-z0-9]{20,}\b/g },
  { type: 'secret', re: /\b(?:xai|gsk)_[A-Za-z0-9_-]{20,}\b/g },
  { type: 'secret', re: /\bGOCSPX-[A-Za-z0-9_-]{16,}\b/g },
  { type: 'secret', re: /\b1\/\/0[0-9A-Za-z_-]{20,}\b/g },
  { type: 'secret', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { type: 'secret', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { type: 'secret', re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { type: 'secret', re: /\bxapp-[0-9A-Za-z-]{16,}\b/g },
  { type: 'secret', re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{16,}/g },
  { type: 'secret', re: /\btskey-[A-Za-z0-9_-]{16,}\b/g },
  { type: 'secret', re: /\b(?:rk|pk|sk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g },
  { type: 'secret', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { type: 'secret', re: /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi },
]

function normalizeKey(key) {
  return String(key ?? '').toLowerCase().replace(/[\s_-]+/g, '')
}

function isMediaContext(key, parent, str) {
  if (DATA_IMAGE_URI_RE.test(str)) return true
  if (key === 'b64_json' || key === 'image_base64') return true
  if (key === 'data' && parent && typeof parent === 'object' && parent.type === 'base64' && typeof parent.media_type === 'string' && parent.media_type.startsWith('image/')) {
    return true
  }
  return false
}

function isVerifiedBase64Image(str) {
  const comma = DATA_IMAGE_URI_RE.test(str) ? str.indexOf(',') : -1
  const payload = comma >= 0 ? str.slice(comma + 1) : str
  if (payload.length < MIN_MEDIA_BASE64_CHARS || payload.length % 4 !== 0) return false
  if (!BASE64_PAYLOAD_RE.test(payload)) return false

  const head = Buffer.from(payload.slice(0, 24), 'base64')
  const tail = Buffer.from(payload.slice(-24), 'base64')

  if (head.length >= 8 && head.subarray(0, 8).equals(PNG_HEAD)) return tail.includes(PNG_IEND)
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return tail.length >= 2 && tail[tail.length - 2] === 0xff && tail[tail.length - 1] === 0xd9
  }
  if (head.length >= 6 && (head.subarray(0, 6).toString('ascii') === 'GIF87a' || head.subarray(0, 6).toString('ascii') === 'GIF89a')) {
    return tail.length >= 1 && tail[tail.length - 1] === 0x3b
  }
  if (head.length >= 12 && head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP') {
    const pad = payload.endsWith('==') ? 2 : (payload.endsWith('=') ? 1 : 0)
    const decodedLen = (payload.length / 4) * 3 - pad
    const riffSize = head.readUInt32LE(4)
    return riffSize + 8 === decodedLen
  }
  return false
}

function mergeCounts(dst, src) {
  for (const [k, v] of Object.entries(src)) {
    dst[k] = (dst[k] ?? 0) + v
  }
}

/** Redact credentials and secrets from plain text. Pure function. */
export function redactEgressText(input) {
  if (typeof input !== 'string' || input.length === 0) {
    return { text: input ?? '', total: 0, counts: {} }
  }
  let text = input
  const counts = {}
  let total = 0

  for (const rule of RULES) {
    rule.re.lastIndex = 0
    if (!rule.re.test(text)) continue
    rule.re.lastIndex = 0
    text = text.replace(rule.re, (_match, field) => {
      counts[rule.type] = (counts[rule.type] ?? 0) + 1
      total += 1
      if (rule.field) return field + REDACTED_SECRET
      return rule.type === 'email' ? '[REDACTED_EMAIL]' : REDACTED_SECRET
    })
  }

  return { text, total, counts }
}

/** Fold user home directories and Tailnet domains before text leaves the machine via shareable surfaces. */
export function redactPrivatePaths(input) {
  if (typeof input !== 'string' || input.length === 0) return input ?? ''
  return input
    .replace(/(?:\/Users\/|\/home\/)[^/\\\s"',}\])]+/g, '~')
    .replace(/\b[A-Za-z]:\\Users\\[^\\/\s"',}\])]+/g, '~')
    .replace(/\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)+\.ts\.net\b/gi, '[TAILNET_HOST]')
}

/** Recursively redact secrets in JSON-compatible values (copy-on-write). Pure function. */
export function redactEgressJson(value, privateValues = []) {
  const counts = {}
  let total = 0

  function walk(node, key, parent) {
    const isSecretKey = key != null && SECRET_KEY_NAMES.has(normalizeKey(key))
    if (isSecretKey && node != null && node !== '' && node !== REDACTED_SECRET) {
      if (typeof node === 'string' && node.trim().length === 0) return node
      counts.secret = (counts.secret ?? 0) + 1
      total += 1
      return REDACTED_SECRET
    }
    if (typeof node === 'string') {
      if (isMediaContext(key, parent, node) && isVerifiedBase64Image(node)) return node
      if ((key === 'attrs_json' || key === 'raw_ref_json' || key === 'evidence_json') && (node.startsWith('{') || node.startsWith('['))) {
        try {
          const parsed = JSON.parse(node)
          const beforeTotal = total
          const nextParsed = walk(parsed, null, null)
          return total > beforeTotal ? JSON.stringify(nextParsed) : node
        } catch (err) {
          void err
        }
      }
      let safe = node
      for (const secret of privateValues) {
        if (!secret || !safe.includes(secret)) continue
        safe = safe.replaceAll(secret, REDACTED_SECRET)
        counts.secret = (counts.secret ?? 0) + 1
        total += 1
      }
      const r = redactEgressText(safe)
      if (r.total > 0) {
        total += r.total
        mergeCounts(counts, r.counts)
        return r.text
      }
      return safe
    }
    if (Array.isArray(node)) {
      let changed = false
      let copy = null
      for (let i = 0; i < node.length; i += 1) {
        const nextItem = walk(node[i], isSecretKey ? key : null, node)
        if (nextItem !== node[i]) {
          if (!changed) {
            changed = true
            copy = node.slice()
          }
          copy[i] = nextItem
        }
      }
      return changed ? copy : node
    }
    if (node && typeof node === 'object') {
      let changed = false
      let copy = null
      for (const k of Object.keys(node)) {
        const nextVal = walk(node[k], k, node)
        if (nextVal !== node[k]) {
          if (!changed) {
            changed = true
            copy = { ...node }
          }
          copy[k] = nextVal
        }
      }
      return changed ? copy : node
    }
    return node
  }

  const next = walk(value, null, null)
  return { value: next, modified: total > 0, total, counts }
}
