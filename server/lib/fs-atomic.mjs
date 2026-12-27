// Atomic file writers (temporary file + fsync + atomic rename).
//
// Exports:
//   - writeFileAtomic(target, data, { mkdir }) / writeJsonAtomic(target, value, { mkdir })
//   - writeFileAtomicAsync(file, data, { mode }): non-blocking writer for HTTP handler paths

import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

const tempPathFor = target => path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${crypto.randomUUID()}.tmp`)

function writeTempThenRename(fsApi, temp, target, data) {
  let fd
  let primaryError = null
  try {
    fd = fsApi.openSync(temp, 'wx', 0o600)
    fsApi.writeFileSync(fd, data, 'utf8')
    fsApi.fsyncSync(fd)
    fsApi.closeSync(fd)
    fd = undefined
    fsApi.renameSync(temp, target)
  } catch (err) {
    primaryError = err
    throw err
  } finally {
    if (fd !== undefined) {
      try {
        fsApi.closeSync(fd)
      } catch (closeErr) {
        if (!primaryError && closeErr?.code !== 'EBADF') throw closeErr
      }
    }
    try {
      fsApi.unlinkSync(temp)
    } catch (unlinkErr) {
      if (!primaryError && unlinkErr?.code !== 'ENOENT') throw unlinkErr
    }
  }
}

export function writeFileAtomic(target, data, { mkdir = true } = {}) {
  const dir = path.dirname(target)
  if (mkdir) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeTempThenRename(fs, tempPathFor(target), target, data)
}

export function writeJsonAtomic(target, value, options) {
  writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`, options)
}

export async function writeFileAtomicAsync(file, data, { mode = 0o600 } = {}) {
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = tempPathFor(file)
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
  try {
    const fh = await fsp.open(tmp, 'wx', mode)
    try {
      let written = 0
      while (written < buf.length) {
        const { bytesWritten } = await fh.write(buf, written, buf.length - written, written)
        if (bytesWritten <= 0) throw Object.assign(new Error(`Short write on ${path.basename(file)}: ${written} / ${buf.length} bytes`), { code: 'EIO' })
        written += bytesWritten
      }
      await fh.sync()
    } finally {
      await fh.close()
    }
    await fsp.rename(tmp, file)
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(rmErr => {
      if (rmErr?.code !== 'ENOENT') console.warn(`[yunna-fs] failed to clean temp file ${tmp}: ${rmErr?.message || rmErr}`)
    })
    throw error
  }
}
