import type { Packet } from '../src/data/exchange'
import type { BatchTranslation } from '../src/data/translate'
import { execFile } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { cstDateStamp } from '../src/data/content-store'
import { createPacket, isoDate, jsonBytes, packetId, readPacket, record, writePacket } from '../src/data/exchange'
import { probeDate, probeSnapshot } from '../src/data/exchange-probe'
import { collectSnapshot } from '../src/data/fetch-sources'
import { parseTranslationRequest } from '../src/data/offline-issue'
import { translateBatch } from '../src/data/translate'
import { collectIfNeeded } from './collect-if-needed'
import { fetchRequest, putParts, readRemoteReceipt, retryTransfer, Sftp, sftpPath, TransferError } from './sftp'

function required(name: string): string {
  const value = process.env[name]
  if (!value)
    throw new Error(`Missing environment value ${name}`)
  return value
}

async function connect(working: string): Promise<Sftp> {
  const user = required('AI_WEEKLY_SFTP_USER')
  const host = required('AI_WEEKLY_SFTP_HOST')
  const port = Number(process.env.AI_WEEKLY_SFTP_PORT || 22)
  if (!/^[a-z][a-z0-9_-]*$/.test(user) || !/^[a-z0-9][a-z0-9.-]*$/i.test(host)
    || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid exchange address')
  }
  const key = join(working, 'identity')
  const hosts = join(working, 'known_hosts')
  await writeFile(key, `${required('AI_WEEKLY_SFTP_KEY').trim()}\n`, { mode: 0o600 })
  await writeFile(hosts, `${required('AI_WEEKLY_SFTP_KNOWN_HOSTS').trim()}\n`, { mode: 0o600 })
  delete process.env.AI_WEEKLY_SFTP_KEY
  return new Sftp(`${user}@${host}`, [
    '-F',
    '/dev/null',
    '-i',
    key,
    `-oPort=${port}`,
    `-oUserKnownHostsFile=${hosts}`,
    '-oGlobalKnownHostsFile=/dev/null',
    '-oStrictHostKeyChecking=yes',
    '-oHostKeyAlias=weekly-exchange',
    '-oBatchMode=yes',
    '-oIdentitiesOnly=yes',
    '-oConnectTimeout=10',
  ])
}

function receiptMatches(receipt: Record<string, unknown>, packet: Packet): boolean {
  return receipt.transferId === packet.manifest.transferId
    && (receipt.payloadSha256 === packet.manifest.payloadSha256 || receipt.status === 'rejected')
    && ['accepted', 'duplicate', 'rejected'].includes(String(receipt.status))
}

async function deliver(sftp: Sftp, working: string, packet: Packet): Promise<Record<string, unknown>> {
  const id = packet.manifest.transferId
  const read = async () => {
    const receipt = await readRemoteReceipt(sftp, working, id)
    if (receipt && !receiptMatches(receipt, packet))
      throw new Error(`Receipt did not match the submitted packet ${id}`)
    return receipt
  }
  try {
    const previous = await retryTransfer(async () => {
      const receipt = await read()
      if (receipt)
        return receipt
      const directory = await writePacket(working, packet)
      await putParts(sftp, directory, id, true)
    })
    if (previous)
      return previous
  }
  catch (error) {
    if (!(error instanceof TransferError))
      throw error
    // 改名可能已完成而连接已断开，尝试读取服务器已写出的回执。
  }
  const deadline = Date.now() + 120000
  do {
    try {
      const receipt = await read()
      if (receipt)
        return receipt
    }
    catch (error) {
      if (!(error instanceof TransferError))
        throw error
    }
    if (Date.now() + 10000 >= deadline)
      break
    await setTimeout(10000)
  } while (Date.now() < deadline)
  throw new Error(`Pending server receipt for ${id}`)
}

async function collect(sftp: Sftp, working: string, runId: string): Promise<void> {
  const alerts = await collectIfNeeded(
    new Date(),
    () => retryTransfer(() => readRemoteReceipt(sftp, working, 'status')),
    () => collectSnapshot({ reportError: false }),
    async (snapshot) => {
      const date = cstDateStamp(new Date(snapshot.collectedAt))
      console.log(`[collect] ${date}, ${snapshot.items.length} items, ${snapshot.errors.length} unavailable sources`)
      if (!snapshot.items.length)
        throw new Error('All RSS sources returned no items')
      const bytes = jsonBytes(snapshot)
      const receipt = await deliver(sftp, working, createPacket('snapshot', `snapshot-${date}-${runId}`, bytes, date))
      console.log(`[collect] ${date} ${receipt.status}`)
      if (receipt.status === 'rejected')
        throw new Error('Server rejected this snapshot')
    },
  )
  if (alerts.length) {
    const message = alerts.join(', ')
    if (process.env.GITHUB_STEP_SUMMARY)
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `AI Weekly — ${message}\n`)
    throw new Error(message)
  }
}

function resultFields(result: BatchTranslation) {
  if (result.status === 'translated')
    return { status: result.status, texts: result.texts }
  if (result.status === 'retryable')
    return { status: result.status, retryAt: result.retryAt }
  return { status: result.status }
}

async function translate(sftp: Sftp, working: string, runId: string, probe: boolean): Promise<void> {
  const output = await retryTransfer(() => sftp.batch(['ls -1 /requests']))
  const requests = output.split(/\r?\n/)
    .map(line => /^(?:\/requests\/)?(\d+-[0-9a-f]{64}\.ready)$/.exec(line.trim())?.[1])
    .filter((name): name is string => name !== undefined)
  let results = 0
  const failures: string[] = []
  for (const name of requests) {
    const directory = join(working, name)
    await mkdir(directory)
    try {
      await fetchRequest(sftp, directory)
    }
    catch (error) {
      if (error instanceof TransferError && /not found|no such file/i.test(error.detail))
        continue // 已发布时服务端会移走待译文件。
      throw error
    }
    const packet = await readPacket(directory)
    const request = parseTranslationRequest(packet)
    if (Date.now() >= Date.parse(request.deadline))
      continue
    for (const batch of request.batches) {
      const identity = {
        requestId: packet.manifest.transferId,
        requestSha256: packet.manifest.payloadSha256,
        batchId: batch.batchId,
      }
      const prefix = probe ? 'probe-' : ''
      const suffix = [request.issueNumber, identity.requestSha256.slice(0, 12), batch.batchId, runId].join('-')
      try {
        const claim = createPacket('claim', `${prefix}claim-${suffix}`, jsonBytes({ ...identity, runId }))
        const receipt = await deliver(sftp, working, claim)
        if (receipt.status === 'rejected')
          continue
        const grant = record(receipt.grant)
        const leaseId = packetId(grant.leaseId)
        const expiresAt = Date.parse(isoDate(grant.expiresAt))
        if (leaseId !== claim.manifest.transferId)
          throw new Error('Lease ID does not match the claim')
        if (Date.now() + 20000 >= expiresAt)
          continue
        const result: BatchTranslation = probe
          ? { status: 'translated', texts: batch.texts.map(text => text ? `验收 ${text}` : '') }
          : await translateBatch(batch.texts)
        const body = jsonBytes({ ...identity, leaseId, ...resultFields(result) })
        const received = await deliver(sftp, working, createPacket('translation-result', `${prefix}result-${suffix}`, body))
        console.log(`[translate] issue ${request.issueNumber}, batch ${batch.batchId
        }, attempt ${grant.attempt}: ${result.status}, ${received.status}`)
        if (received.status === 'rejected')
          failures.push(`${request.issueNumber}/${batch.batchId}`)
        else
          results++
      }
      catch {
        failures.push(`${request.issueNumber}/${batch.batchId}`)
      }
    }
  }
  if (failures.length)
    throw new Error(`Unconfirmed translation batches: ${failures.join(', ')}`)
  if (probe && results === 0)
    throw new Error('No synthetic translation made a complete round trip')
  console.log(`[translate] ${results} batch receipts`)
}

async function expectDenied(name: string, operation: () => Promise<unknown>, reason?: RegExp): Promise<void> {
  try {
    await operation()
  }
  catch (error) {
    if (error instanceof TransferError && (!reason || reason.test(error.detail))) {
      console.log(`[probe] denied ${name}`)
      return
    }
    throw new Error(`Inconclusive denial for ${name}`)
  }
  throw new Error(`Unexpected access for ${name}`)
}

async function probe(sftp: Sftp, working: string, runId: string, role: 'collect' | 'translate'): Promise<void> {
  if (process.env.AI_WEEKLY_EXCHANGE_ENV !== 'stage')
    throw new Error('Probe requires staging')
  const marker = join(working, 'marker')
  await sftp.batch([`get /role.txt ${sftpPath(marker)}`])
  if ((await readFile(marker, 'utf8')).trim() !== role)
    throw new Error('Unexpected SFTP role marker')
  const peer = role === 'collect' ? 'translate' : 'collect'
  await expectDenied('peer role lookup', () => sftp.batch([`get /../${peer}/role.txt ${sftpPath(marker)}`]), /denied|not found|no such file/i)
  await expectDenied('archive lookup', () => sftp.batch(['ls /data/issues']), /denied|not found|no such file/i)
  await expectDenied('receipt write', () => sftp.batch([`mkdir /receipts/probe-${runId}`]), /denied|failure/i)
  if (role === 'translate')
    await expectDenied('request write', () => sftp.batch([`mkdir /requests/probe-${runId}`]), /denied|failure/i)
  await expectDenied('remote shell', () => sftp.shell(['-T']), /sftp connections only/i)
  await expectDenied('TCP forwarding', () => sftp.shell(['-W', '127.0.0.1:22']), /administratively prohibited|forwarding failed/i)

  const wrong = join(working, 'wrong-host')
  await promisify(execFile)('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', wrong])
  const parts = (await readFile(`${wrong}.pub`, 'utf8')).trim().split(/\s+/)
  const wrongHosts = join(working, 'wrong-known-hosts')
  await writeFile(wrongHosts, `weekly-exchange ${parts.slice(0, 2).join(' ')}\n`)
  await expectDenied('mismatched host key', () => sftp.batch(['ls /'], wrongHosts), /host key verification failed/i)

  if (role === 'translate') {
    await translate(sftp, working, runId, true)
    return
  }

  const id = `probe-snapshot-${runId}`
  const packet = createPacket('snapshot', id, jsonBytes(probeSnapshot), probeDate)
  const directory = await writePacket(working, packet)
  await putParts(sftp, directory, id, false)
  await setTimeout(75000)
  if (await readRemoteReceipt(sftp, working, id))
    throw new Error('A partial transfer was read as complete')
  const receipt = await deliver(sftp, working, packet)
  if (receipt.status !== 'accepted' && receipt.status !== 'duplicate')
    throw new Error('Synthetic snapshot was not accepted')
  await putParts(sftp, directory, id, true)
  const stop = Date.now() + 120000
  do {
    const entries = await sftp.batch(['ls -1 /inbox'])
    if (!entries.includes(`${id}.ready`))
      break
    if (Date.now() + 10000 >= stop)
      throw new Error('The retransmitted snapshot was not picked up')
    await setTimeout(10000)
  } while (Date.now() < stop)
  const replay = await readRemoteReceipt(sftp, working, id)
  if (replay?.manifestSha256 !== receipt.manifestSha256 || replay?.status !== receipt.status)
    throw new Error('The retransmission did not preserve the original receipt')
  const corrupt = createPacket('snapshot', `probe-corrupt-${runId}`, jsonBytes(probeSnapshot), probeDate)
  corrupt.bytes = jsonBytes({ invalid: true })
  if ((await deliver(sftp, working, corrupt)).status !== 'rejected')
    throw new Error('A corrupt packet was accepted')
  console.log('[probe] partial upload ignored, snapshot acknowledged, corrupt data rejected')
}

const working = await mkdtemp(join(tmpdir(), 'weekly-exchange-'))
try {
  const sftp = await connect(working)
  const id = packetId(`${required('GITHUB_RUN_ID')}-${required('GITHUB_RUN_ATTEMPT')}`)
  const mode = process.argv[2]
  const role = process.env.AI_WEEKLY_ROLE
  if (mode === 'collect' && role === 'collect')
    await collect(sftp, working, id)
  else if (mode === 'translate' && role === 'translate')
    await translate(sftp, working, id, false)
  else if (mode === 'probe' && (role === 'collect' || role === 'translate'))
    await probe(sftp, working, id, role)
  else
    throw new Error('Expected a matching exchange role and mode')
}
finally {
  await rm(working, { recursive: true, force: true })
}
