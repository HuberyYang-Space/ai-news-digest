import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

export function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code
}

export function jsonBytes(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`)
}

export async function readRegularFile(path: string, maximum: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const initial = await file.stat()
    if (!initial.isFile())
      throw new Error('Expected an ordinary file')
    if (initial.size > maximum)
      throw new Error('Packet file exceeded its size limit')
    const bytes = Buffer.allocUnsafe(initial.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, null)
      if (!bytesRead)
        break
      offset += bytesRead
    }
    if (offset !== initial.size)
      throw new Error('Packet file changed during read')
    return bytes.subarray(0, offset)
  }
  finally {
    await file.close()
  }
}

async function withTemporaryFile<T>(path: string, bytes: Uint8Array, commit: (temporary: string) => Promise<T>): Promise<T> {
  const directory = dirname(path)
  await mkdir(directory, { recursive: true })
  const temporary = join(directory, `.${basename(path)}.${randomUUID()}.part`)
  try {
    const file = await open(temporary, 'wx', 0o640)
    try {
      await file.writeFile(bytes)
      await file.sync()
    }
    finally {
      await file.close()
    }
    return await commit(temporary)
  }
  finally {
    await rm(temporary, { force: true })
  }
}

export async function writeAtomic(path: string, bytes: Uint8Array): Promise<void> {
  await withTemporaryFile(path, bytes, temporary => rename(temporary, path))
}

export async function writeOnce(path: string, bytes: Buffer, conflict: string): Promise<'accepted' | 'duplicate'> {
  return withTemporaryFile(path, bytes, async (temporary) => {
    try {
      await link(temporary, path)
      return 'accepted'
    }
    catch (error) {
      if (!hasCode(error, 'EEXIST'))
        throw error
      if (!bytes.equals(await readFile(path)))
        throw new Error(conflict)
      return 'duplicate'
    }
  })
}
