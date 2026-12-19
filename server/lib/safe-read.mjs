// Low-level safe regular-file open & bounded read helpers.
// Opens with O_NONBLOCK and verifies fstat().isFile() so FIFOs/devices cannot stall the event loop.

import fs from 'node:fs'

const { O_RDONLY, O_NONBLOCK } = fs.constants
const SAFE_OPEN_FLAGS = O_RDONLY | O_NONBLOCK

/**
 * @param {string} reason
 * @param {string} file
 * @returns {Error & { code?: string, reason?: string, size?: number }}
 */
export function unsafePath(reason, file) {
  /** @type {Error & { code?: string, reason?: string, size?: number }} */
  const error = new Error(`YUNNA_PATH_UNSAFE: ${reason}: ${file}`)
  error.code = 'YUNNA_PATH_UNSAFE'
  error.reason = reason
  return error
}

export function isRegularFile(file) {
  if (typeof file !== 'string' || !file) return false
  try {
    return fs.statSync(file).isFile()
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR' || err?.code === 'EACCES') return false
    return false
  }
}

export function openRegularFile(file, { allowDirs = false } = {}) {
  const fd = fs.openSync(file, SAFE_OPEN_FLAGS)
  let stat
  try {
    stat = fs.fstatSync(fd)
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
  if (!stat.isFile() && !(allowDirs && stat.isDirectory())) {
    fs.closeSync(fd)
    throw unsafePath('not-regular-file', file)
  }
  return { fd, stat }
}

export function readFdBytes(fd, limit, { sizeHint = null } = {}) {
  const chunks = []
  let total = 0
  let position = 0
  const hinted = Number.isSafeInteger(sizeHint) && sizeHint >= 0
  while (total < limit) {
    const want = hinted && total === 0 ? sizeHint + 1 : 1 << 20
    const chunk = Buffer.allocUnsafe(Math.min(limit - total, want))
    const read = fs.readSync(fd, chunk, 0, chunk.length, position)
    if (read <= 0) break
    chunks.push(read === chunk.length ? chunk : chunk.subarray(0, read))
    total += read
    position += read
    if (hinted && read < chunk.length) break
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total)
}

export function readRegularFileSync(file, encoding = null, { maxBytes = Infinity } = {}) {
  const { fd, stat } = openRegularFile(file)
  try {
    const buffer = readFdBytes(
      fd,
      Number.isFinite(maxBytes) ? maxBytes : Math.max(stat.size, 0) + (64 << 20),
      { sizeHint: Math.max(stat.size, 0) },
    )
    return encoding ? buffer.toString(encoding) : buffer
  } finally {
    fs.closeSync(fd)
  }
}
