import type { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { cstDateStamp } from './content-store'
import { hasCode, jsonBytes, readRegularFile, writeOnce } from './file-io'

const kinds = ['snapshot', 'translation-request', 'claim', 'translation-result'] as const
type PacketKind = typeof kinds[number]
const safeId = /^[a-z0-9][a-z0-9-]{0,159}$/
const sha256Pattern = /^[0-9a-f]{64}$/

interface Manifest {
  version: 1
  kind: PacketKind
  transferId: string
  payloadSha256: string
  captureDate?: string
}

export interface Packet {
  manifest: Manifest
  bytes: Buffer
}

export { jsonBytes } from './file-io'

export function checksum(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a JSON object')
  return value as Record<string, unknown>
}

export function packetId(value: unknown): string {
  if (typeof value !== 'string' || !safeId.test(value))
    throw new Error('Invalid transfer ID')
  return value
}

export function isoDate(value: unknown): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value)
    throw new Error('Invalid ISO timestamp')
  return value
}

export function createPacket(kind: PacketKind, transferId: string, bytes: Buffer, captureDate?: string): Packet {
  return {
    manifest: { version: 1, kind, transferId: packetId(transferId), payloadSha256: checksum(bytes), captureDate },
    bytes,
  }
}

export async function writePacket(root: string, packet: Packet): Promise<string> {
  const id = packetId(packet.manifest.transferId)
  await mkdir(root, { recursive: true })
  const ready = join(root, `${id}.ready`)
  const temporary = await mkdtemp(join(root, `.${id}.part-`))
  try {
    await writeFile(join(temporary, 'manifest.json'), jsonBytes(packet.manifest), { mode: 0o640 })
    await writeFile(join(temporary, 'payload.json'), packet.bytes, { mode: 0o640 })
    await chmod(temporary, 0o750)
    try {
      await rename(temporary, ready)
    }
    catch (error) {
      if (!hasCode(error, 'EEXIST') && !hasCode(error, 'ENOTEMPTY'))
        throw error
      const existing = await readPacket(ready)
      if (JSON.stringify(existing.manifest) !== JSON.stringify(packet.manifest) || !existing.bytes.equals(packet.bytes))
        throw new Error('Different packet with the same transfer ID')
    }
    return ready
  }
  finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

export async function readPacket(directory: string): Promise<Packet> {
  const name = basename(directory)
  if (!name.endsWith('.ready') || !(await lstat(directory)).isDirectory())
    throw new Error('Expected a ready packet directory')
  const raw = record(JSON.parse((await readRegularFile(join(directory, 'manifest.json'), 4096)).toString('utf8')))
  const id = packetId(raw.transferId)
  const kind = kinds.find(kind => kind === raw.kind)
  if (raw.version !== 1 || name !== `${id}.ready` || !kind)
    throw new Error('Invalid packet manifest')
  if (raw.captureDate !== undefined && (typeof raw.captureDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.captureDate)))
    throw new Error('Invalid capture date')
  const bytes = await readRegularFile(join(directory, 'payload.json'), 8 * 1024 * 1024)
  if (typeof raw.payloadSha256 !== 'string' || !sha256Pattern.test(raw.payloadSha256) || checksum(bytes) !== raw.payloadSha256)
    throw new Error('Invalid payload SHA-256')
  return { manifest: createPacket(kind, id, bytes, raw.captureDate).manifest, bytes }
}

export function packetData(packet: Packet): Record<string, unknown> {
  return record(JSON.parse(packet.bytes.toString('utf8')))
}

export async function acceptSnapshot(dataRoot: string, packet: Packet): Promise<'accepted' | 'duplicate'> {
  if (packet.manifest.kind !== 'snapshot')
    throw new Error('Expected a snapshot')
  const { items, errors, collectedAt } = packetData(packet)
  const date = cstDateStamp(new Date(isoDate(collectedAt)))
  if (packet.manifest.captureDate !== date)
    throw new Error('Inconsistent snapshot capture date')
  if (!Array.isArray(items) || items.length === 0 || !Array.isArray(errors))
    throw new Error('Expected a nonempty snapshot')
  for (const item of items) {
    const { title, link, description, pubDate, source, category } = record(item)
    if (typeof title !== 'string' || !title || typeof link !== 'string' || !/^https?:\/\//i.test(link)
      || typeof description !== 'string' || typeof pubDate !== 'string'
      || typeof source !== 'string' || typeof category !== 'string') {
      throw new Error('Invalid snapshot item')
    }
    if (pubDate)
      isoDate(pubDate)
  }
  for (const item of errors) {
    const { source, message } = record(item)
    if (typeof source !== 'string' || typeof message !== 'string')
      throw new Error('Invalid snapshot source error')
  }
  return writeOnce(join(dataRoot, 'snapshots', `${date}.json`), packet.bytes, 'A different snapshot is already archived for this date')
}
