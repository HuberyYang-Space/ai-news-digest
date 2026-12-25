import type { Packet } from './exchange'
import type { Grant, PendingIssue } from './offline-issue'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { cstDateStamp } from './content-store'
import { acceptSnapshot, checksum, isoDate, packetData, packetId, readPacket } from './exchange'
import { hasCode, jsonBytes, writeAtomic } from './file-io'
import { applyTranslation, claimBatch } from './offline-issue'

const roles = ['collect', 'translate'] as const
type Role = typeof roles[number]

export interface ExchangeLayout {
  dataRoot: string
  exchangeRoot: string
  stateRoot: string
  environment?: 'stage' | 'production'
}

export interface Receipt {
  transferId: string
  payloadSha256?: string
  manifestSha256?: string
  status: 'accepted' | 'duplicate' | 'rejected'
  grant?: Grant
  requestId?: string
  reason?: string
}

export async function readOptionalJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  }
  catch (error) {
    if (hasCode(error, 'ENOENT'))
      return undefined
    throw error
  }
}

export function pendingPath(layout: ExchangeLayout): string {
  return join(layout.stateRoot, 'pending.json')
}

async function readyNames(root: string): Promise<string[]> {
  try {
    return (await readdir(root)).filter(name => /^[a-z0-9][a-z0-9-]{0,159}\.ready$/.test(name)).sort()
  }
  catch (error) {
    if (hasCode(error, 'ENOENT'))
      return []
    throw error
  }
}

async function acceptPacket(layout: ExchangeLayout, role: Role, packet: Packet, now: Date): Promise<Pick<Receipt, 'status' | 'grant' | 'requestId'>> {
  const { kind, transferId } = packet.manifest
  if (role === 'collect' && kind === 'snapshot') {
    const synthetic = transferId.startsWith('probe-')
    if (synthetic && layout.environment !== 'stage')
      throw new Error('A probe packet requires staging')
    // 回执过期后仍按公开刊期保护已清理的日期，漏刊时允许补投。
    const date = packet.manifest.captureDate
    const day = 86400000
    if (layout.environment === 'production' && date && date < cstDateStamp(new Date(now.getTime() - 13 * day))) {
      const status = await readOptionalJson<{ end: string }>(join(layout.exchangeRoot, 'collect/receipts/status.json'))
      const end = Date.parse(isoDate(status?.end))
      if (date < cstDateStamp(new Date(end - day)))
        throw new Error('Snapshot outside retention window')
    }
    const data = synthetic ? join(layout.stateRoot, 'probe') : layout.dataRoot
    return { status: await acceptSnapshot(data, packet) }
  }
  if (role !== 'translate' || (kind !== 'claim' && kind !== 'translation-result'))
    throw new Error('Packet kind is not allowed for this role')

  const pending = await readOptionalJson<PendingIssue>(pendingPath(layout))
  if (!pending)
    throw new Error('No pending issue')
  if (Boolean(pending.probe) !== transferId.startsWith('probe-'))
    throw new Error('The packet does not match the pending issue mode')
  const data = packetData(packet)
  const result = kind === 'claim'
    ? { status: 'accepted' as const, grant: claimBatch(pending, data, transferId, now) }
    : { status: applyTranslation(pending, data, now) }
  await writeAtomic(pendingPath(layout), jsonBytes(pending))
  return { ...result, requestId: pending.requestId }
}

function rejection(error: unknown): string {
  // JSON 解析异常可能包含原文，只记录固定原因。
  return error instanceof Error && !(error instanceof SyntaxError) ? error.message : 'Invalid packet JSON'
}

async function finishPacket(layout: ExchangeLayout, role: Role, path: string, name: string, clock: () => Date): Promise<void> {
  const id = packetId(name.slice(0, -'.ready'.length))
  const privateReceipt = join(layout.stateRoot, 'receipts', role, `${id}.json`)
  const outgoingReceipt = join(layout.exchangeRoot, role, 'receipts', `${id}.json`)
  const known = await readOptionalJson<Receipt>(privateReceipt)
  let packet: Packet | undefined
  let reason = 'Invalid packet'

  try {
    packet = await readPacket(path)
  }
  catch (error) {
    reason = rejection(error)
  }

  const payloadSha256 = packet?.manifest.payloadSha256
  const manifestSha256 = packet && checksum(jsonBytes(packet.manifest))
  if (known && known.manifestSha256 !== manifestSha256) {
    console.warn(`[exchange] conflicting transfer ID for ${role}/${id}`)
    await rejectPacket(layout, role, path, name)
    return
  }

  let receipt = known
  if (!receipt) {
    try {
      if (!packet)
        throw new Error(reason)
      const disposition = await acceptPacket(layout, role, packet, clock())
      receipt = { transferId: id, payloadSha256, manifestSha256, ...disposition }
    }
    catch (error) {
      // 存储故障保留已认领的包，下一轮继续校验和入档。
      if (error && typeof error === 'object' && 'code' in error)
        throw error
      receipt = { transferId: id, payloadSha256, manifestSha256, status: 'rejected', reason: rejection(error) }
    }
    await writeAtomic(privateReceipt, jsonBytes(receipt))
  }

  await writeAtomic(outgoingReceipt, jsonBytes(receipt))
  if (receipt.status === 'rejected')
    await rejectPacket(layout, role, path, name)
  else
    await rm(path, { recursive: true, force: true })
  // eslint-disable-next-line no-console -- 系统日志记录交接结果，用于验收和重放定位。
  console.log(`[exchange] ${role}/${id} ${receipt.status}`)
}

async function rejectPacket(layout: ExchangeLayout, role: Role, path: string, name: string): Promise<void> {
  const root = join(layout.stateRoot, 'rejected', role)
  await mkdir(root, { recursive: true, mode: 0o700 })
  await rename(path, join(root, `${randomUUID()}-${name}`))
}

/** 调用方持有应用写锁。先移入应用私有目录，避免上传账户替换校验路径。 */
export async function receiveExchange(layout: ExchangeLayout, clock: () => Date = () => new Date()): Promise<void> {
  for (const role of roles) {
    const incoming = join(layout.exchangeRoot, role, 'inbox')
    const claimed = join(layout.stateRoot, 'intake', role)
    await mkdir(claimed, { recursive: true, mode: 0o700 })
    for (const name of await readyNames(claimed))
      await finishPacket(layout, role, join(claimed, name), name, clock)
    for (const name of await readyNames(incoming)) {
      const path = join(claimed, name)
      try {
        await rename(join(incoming, name), path)
      }
      catch (error) {
        if (hasCode(error, 'ENOENT'))
          continue
        throw error
      }
      await finishPacket(layout, role, path, name, clock)
    }
  }
}
