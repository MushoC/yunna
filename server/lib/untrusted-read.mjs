// Safe local file reader that prevents blocking on FIFOs or loading oversized files.
// Uses O_NONBLOCK + fstat regular-file verification + explicit byte caps.

import fs from 'node:fs'
import { openRegularFile, readFdBytes, unsafePath } from './safe-read.mjs'

export const UNTRUSTED_JSON_MAX_BYTES = 16 * 1024 * 1024
export const UNTRUSTED_JSONL_MAX_BYTES = 64 * 1024 * 1024

function tooBig(file, size) {
  const error = unsafePath('too-big', file)
  error.size = size
  return error
}

export function isUntrustedReadError(error) {
  return error?.code === 'YUNNA_PATH_UNSAFE' || error?.code === 'DESK_PATH_UNSAFE'
}

export function readUntrustedBytes(file, { maxBytes = UNTRUSTED_JSON_MAX_BYTES } = {}) {
  let opened
  try {
    opened = openRegularFile(file)
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
  const { fd, stat } = opened
  try {
    if (stat.size > maxBytes) throw tooBig(file, stat.size)
    const buffer = readFdBytes(fd, maxBytes + 1)
    if (buffer.length > maxBytes) throw tooBig(file, buffer.length)
    return buffer
  } finally {
    fs.closeSync(fd)
  }
}

export function readUntrustedText(file, options = {}) {
  const buffer = readUntrustedBytes(file, options)
  return buffer === null ? null : buffer.toString('utf8')
}

export function readUntrustedJson(file, options = {}) {
  const text = readUntrustedText(file, options)
  return text === null ? undefined : JSON.parse(text)
}

export function readUntrustedJsonl(file, { maxBytes = UNTRUSTED_JSONL_MAX_BYTES } = {}) {
  const text = readUntrustedText(file, { maxBytes })
  if (text === null) return null
  const rows = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      rows.push(JSON.parse(line))
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err
    }
  }
  return rows
}

export function appendUntrustedText(file, text, { mode = 0o666 } = {}) {
  const { O_WRONLY, O_APPEND, O_CREAT, O_NONBLOCK } = fs.constants
  let fd
  try {
    fd = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NONBLOCK, mode)
  } catch (error) {
    if (error.code === 'ENXIO') throw unsafePath('not-regular-file', file)
    throw error
  }
  try {
    if (!fs.fstatSync(fd).isFile()) throw unsafePath('not-regular-file', file)
    const buffer = Buffer.from(text, 'utf8')
    for (let offset = 0; offset < buffer.length;) offset += fs.writeSync(fd, buffer, offset)
  } finally {
    fs.closeSync(fd)
  }
}
