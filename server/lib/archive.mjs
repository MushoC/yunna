// A positive file manifest is the only input to an archive prompt. Never give an agent a directory to sync.
import { canonicalizeProjectName } from './canonical-project.mjs'
import { redactEgressText } from './egress-redact.mjs'

const restricted = /passport|visa|h1b|i797|i94|ssn|tax|w2|1040|bank|resume|financ|invoice|payroll|salary|证件|护照|身份证|签证|税|合同|工资|薪|财务|银行|发票|简历/
const privateFile = /(?:^|\/)(?:\.env[^/]*|\.dev\.vars[^/]*|\.privacy-local\.json|\.(?:npmrc|netrc|pgpass)|cloud-quota-ledger\.json|cookies\.txt|passwords\.csv|id_(?:rsa|dsa|ecdsa|ed25519)|auth\.json|[^/]*\.(?:env|pem|key|p12|pfx|p8|jks|db|sqlite[^/]*|jsonl))(?:-(?:wal|shm|journal)|\.(?:bak|old|orig|gz|zst|\d+)|~)*(?:\/|$)/
const checkout = /(?:^|\/)(?:\.git|\.private|\.yunna|\.docker|\.kube|\.claude|\.codex|\.worktrees|[^/]*-wt(?:-[^/]*)?)(?:\/|$)/
const norm = s => s.normalize('NFKC').toLowerCase().replaceAll('\\', '/')
const compact = s => norm(s).replace(/[\s_.-]/g, '')

export function familyName(value) {
  if (typeof value !== 'string') return null
  const parts = value.replaceAll('\\', '/').split('/')
  const slot = parts.findIndex((v, i) => v === 'worktrees' && ['.codex','.claude'].includes(parts[i-1]))
  const embedded = parts.findIndex(v => v === '.worktrees' || v === '.git')
  const name = slot >= 0 ? (slot > 1 && parts.includes('Projects') && parts[slot - 1] === '.claude'
    ? parts[slot - 2] : parts[slot + 2]) : embedded > 0 ? parts[embedded - 1] : parts.at(-1)
  return canonicalizeProjectName(name?.replace(/-wt(?:-.*)?$/i, ''))
}

export function safeArchivePath(value, blocklist) {
  if (typeof value !== 'string' || !value || /[:\u0000-\u001f\u007f\\\u202a-\u202e\u2066-\u2069]/.test(value)) return false
  const normalized = norm(value)
  if (normalized.split('/').some(s => !s || s === '.' || s === '..' || s.endsWith(' ') || s.endsWith('.'))) return false
  if (blocklist.some(v => normalized.includes(norm(v)) || compact(normalized).includes(compact(v)))) return false
  return !checkout.test(normalized) && !restricted.test(compact(normalized)) && !privateFile.test(normalized)
    && !/secret|token|credential/.test(compact(normalized)) && !redactEgressText(value).total
}

// A malformed deny rule disables archiving. A worktree name cannot grant permission to its parent.
export function archivePolicy(value, homes = []) {
  const allow = value.archive_allowlist
  const rules = value.archive_blocklist
  if (!Array.isArray(allow) || !allow.length || !Array.isArray(rules) || !rules.every(v => typeof v === 'string' && compact(v) && !/[*?]/.test(v))) return null
  const block = rules.map(rule => {
    const name = norm(rule.trim())
    const home = homes.map(norm).find(prefix => name === prefix || name.startsWith(prefix + '/'))
    return home ? '~' + name.slice(home.length) : name
  })
  return {
    allows: family => allow.includes(family) && familyName(family) === family && family !== '_colab-shared'
      && safeArchivePath(family, block),
    safe: file => safeArchivePath(file, block),
  }
}

export function archivePrompt(candidates, policy, remote, lang = 'zh') {
  if (!policy || !Array.isArray(candidates)) return null
  const rows = []
  let skipped = 0
  let unlisted = 0
  for (const group of candidates) {
    if (!policy.allows(group.project_id) || !policy.safe(group.root) || !group.root.endsWith('/' + group.project_id)) continue
    skipped += group.skipped ?? 0
    unlisted += group.file_count - group.files.length
    for (const item of group.files) {
      if (!policy.safe(item.path) || !policy.safe(group.root + '/' + item.path)) continue
      rows.push(JSON.stringify({ source: group.root + '/' + item.path,
        destination: '/Project-Archive/' + group.project_id + '/' + item.path,
        bytes: item.bytes, modified_ms: item.modified_ms }))
    }
  }
  if (!rows.length) return null
  const target = remote ?? 'drive'
  if (typeof target !== 'string' || !/^[a-zA-Z0-9][\w.-]{0,63}$/.test(target)) return null
  if (lang === 'en') {
    return redactEgressText(`Run a local cold archive using gws and rclone. Filtered out ${skipped} items (including directories); this manifest covers policy-approved files only${unlisted ? `; each project lists only the largest batch (${unlisted} smaller files omitted and out of scope)` : ''}. Process only the regular files listed as JSON lines below. Pass paths strictly as data — never interpolate into shell strings, recursively upload directories, glob, sync, overwrite, delete, or move originals.
1. Verify personal Drive quota and binding with gws drive about get --params '{"fields":"storageQuota,user(permissionId)"}' and rclone about ${target}: --json. Stop if either account cannot be verified. Root is fixed at /Project-Archive/; keep /Project-Archive/_colab-shared/ untouched.
2. Re-check the local Yunna archive policy, parent project, real path, file type, size, and mtime for each item (~ is local home). Exclude symlinks, worktrees, sensitive files, and modified files. Never widen scope. Present source, destination, size, conflicts, and verification plan, then wait for user approval.
3. After approval, re-verify every row. Run rclone copyto --immutable <source> ${target}:<destination> per file, verify hashes and sizes with rclone, and confirm remote entries with gws drive files list. Keep all originals, report verified and skipped items, and do not auto-retry.

${rows.join('\n')}`).text
  }
  return redactEgressText(`请在本机用 gws 和 rclone 做一次冷归档。已过滤 ${skipped} 项（含目录），清单只覆盖通过策略的文件${unlisted ? `；每个项目只列体积最大的一批，另有 ${unlisted} 个较小文件未列，不在本次归档范围内` : ''}。仅处理下列 JSON 行中的普通文件，路径按数据传参，禁止拼接 Shell、递归上传目录、通配、同步、覆盖、删除或迁移源文件。
1. 用 gws drive about get --params '{"fields":"storageQuota,user(permissionId)"}' 和 rclone about ${target}: --json 核对个人云盘、可用空间与绑定。两者账户无法核实时停止。根目录固定 /Project-Archive/，共享区 /Project-Archive/_colab-shared/ 独立保留。
2. 逐项复查本机 Yunna 归档策略、所在主项目、真实路径、文件类型、大小和修改时间。路径中的 ~ 是本机主目录。排除链接、工作树、敏感资料和已变化文件。禁止扩大范围。先列来源、目的地、大小、冲突与校验计划，等用户确认。
3. 确认后再次逐项核对。每行独立用 rclone copyto --immutable <source> ${target}:<destination>，用 rclone 校验文件散列和大小，再用 gws drive files list 核对云端条目。保留原件，报告已校验项和跳过项，不自动重试。

${rows.join('\n')}`).text
}
