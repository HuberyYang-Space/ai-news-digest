import type { Snapshot } from '../src/data/types'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
// eslint-disable-next-line test/no-import-node-test -- 本项目的回归用例使用 Node 内置运行器。
import { test } from 'node:test'
import { readIssue } from '../src/data/content-store'

const snapshot: Snapshot = {
  collectedAt: '2026-12-13T23:23:00.000Z',
  items: [{
    title: 'An article',
    link: 'https://example.com/article',
    description: 'Summary',
    pubDate: '2026-12-13T16:00:00.000Z',
    source: 'Example',
    category: 'Community',
  }],
  errors: [{ source: 'Unavailable', message: 'Timeout' }],
}

test('published issues use the configured absolute data directory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'weekly-content-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const previous = process.env.AI_WEEKLY_DATA_DIR
  t.after(() => {
    if (previous === undefined)
      delete process.env.AI_WEEKLY_DATA_DIR
    else
      process.env.AI_WEEKLY_DATA_DIR = previous
  })
  process.env.AI_WEEKLY_DATA_DIR = root
  await mkdir(join(root, 'issues'))
  await writeFile(join(root, 'issues', '001.json'), JSON.stringify({ number: 1 }))
  assert.deepEqual(await readIssue(1), { number: 1 })
})

test('receives a complete packet, rejects altered bytes and ignores incomplete directories', async (t) => {
  const { createPacket, jsonBytes, readPacket, writePacket } = await import('../src/data/exchange')
  const root = await mkdtemp(join(tmpdir(), 'weekly-packet-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bytes = jsonBytes(snapshot)
  const ready = await writePacket(root, createPacket('snapshot', 'capture-17', bytes, '2026-12-14'))
  assert.deepEqual((await readPacket(ready)).bytes, bytes)
  await writeFile(join(ready, 'payload.json'), '{}')
  await assert.rejects(readPacket(ready), /SHA-256/)
  await rename(ready, join(root, 'capture-17.part'))
  await assert.rejects(readPacket(join(root, 'capture-17.part')), /ready/)
})

test('archives the first valid snapshot and acknowledges identical retransmission', async (t) => {
  const { acceptSnapshot, createPacket, jsonBytes } = await import('../src/data/exchange')
  const root = await mkdtemp(join(tmpdir(), 'weekly-snapshot-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const original = jsonBytes(snapshot)
  const packet = createPacket('snapshot', 'capture-17', original, '2026-12-14')
  assert.equal(await acceptSnapshot(root, packet), 'accepted')
  assert.equal(await acceptSnapshot(root, packet), 'duplicate')
  const altered = jsonBytes({ ...snapshot, errors: [] })
  await assert.rejects(
    acceptSnapshot(root, createPacket('snapshot', 'capture-18', altered, '2026-12-14')),
    /different snapshot/,
  )
  await assert.rejects(
    acceptSnapshot(root, createPacket('snapshot', 'capture-19', original, '2026-12-13')),
    /capture date/,
  )
  assert.deepEqual(await readFile(join(root, 'snapshots', '2026-12-14.json')), original)
})

test('server accepts whole packets, persists receipts and rejects cross-role delivery', async (t) => {
  const { createPacket, jsonBytes, writePacket } = await import('../src/data/exchange')
  const { receiveExchange } = await import('../src/data/exchange-server')
  const root = await mkdtemp(join(tmpdir(), 'weekly-intake-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const layout = {
    dataRoot: join(root, 'data'),
    exchangeRoot: join(root, 'exchange'),
    stateRoot: join(root, 'state'),
    pointer: join(root, 'web/ai-news-digest'),
  }
  const inbox = join(layout.exchangeRoot, 'collect', 'inbox')
  const receiptDir = join(layout.exchangeRoot, 'collect', 'receipts')
  const packet = createPacket('snapshot', 'test-snapshot', jsonBytes(snapshot), '2026-12-14')
  const ready = await writePacket(inbox, packet)
  await rename(ready, join(inbox, 'test-snapshot.part'))
  await receiveExchange(layout)
  await assert.rejects(readFile(join(receiptDir, 'test-snapshot.json')), { code: 'ENOENT' })
  await rename(join(inbox, 'test-snapshot.part'), ready)
  await receiveExchange(layout)
  const receipt = await readFile(join(receiptDir, 'test-snapshot.json'), 'utf8')
  assert.equal(JSON.parse(receipt).status, 'accepted')
  assert.equal(JSON.parse(receipt).payloadSha256, packet.manifest.payloadSha256)
  await writePacket(inbox, packet)
  await receiveExchange(layout)
  assert.equal(await readFile(join(receiptDir, 'test-snapshot.json'), 'utf8'), receipt)
  const unauthorized = createPacket('claim', 'test-claim', jsonBytes({}))
  await writePacket(inbox, unauthorized)
  await receiveExchange(layout)
  assert.equal(JSON.parse(await readFile(join(receiptDir, 'test-claim.json'), 'utf8')).status, 'rejected')
})

test('DeepL classification preserves input order and rejects incomplete responses', async (t) => {
  const { translateBatch, translateTexts } = await import('../src/data/translate')
  const previous = process.env.DEEPL_API_KEY
  process.env.DEEPL_API_KEY = 'test-key'
  t.after(() => {
    if (previous === undefined)
      delete process.env.DEEPL_API_KEY
    else
      process.env.DEEPL_API_KEY = previous
  })
  const input = ['Title', '', 'Summary']
  const fetchMock = t.mock.method(globalThis, 'fetch', async () =>
    new Response(JSON.stringify({ translations: [{ text: '标题' }, { text: '摘要' }] })))
  assert.deepEqual(await translateBatch(input), { status: 'translated', texts: ['标题', '', '摘要'] })
  fetchMock.mock.mockImplementation(async () => new Response('{}', { status: 429, headers: { 'Retry-After': '60' } }))
  const limited = await translateBatch(input)
  assert.equal(limited.status, 'retryable')
  assert.ok('retryAt' in limited && Date.parse(limited.retryAt ?? '') > Date.now())
  fetchMock.mock.mockImplementation(async () => new Response('{}', { status: 403 }))
  assert.equal((await translateBatch(input)).status, 'terminal')
  assert.deepEqual(await translateTexts(input), { texts: input, translated: false })
  fetchMock.mock.mockImplementation(async () => new Response(JSON.stringify({ translations: [{ text: '标题' }] })))
  assert.equal((await translateBatch(input)).status, 'retryable')
})

test('a source timeout closes the request that never finishes sending RSS', { timeout: 23000 }, async (t) => {
  const { fetchSource } = await import('../src/data/fetch-sources')
  let disconnected = false
  const server = createServer((_request, response) => {
    response.on('close', () => {
      disconnected = true
    })
    response.writeHead(200, { 'Content-Type': 'application/rss+xml' })
    response.write('<rss><channel>')
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address !== 'string')
  const source = {
    name: 'loopback feed',
    category: 'test',
    url: `http://127.0.0.1:${address.port}`,
  }
  const result = await fetchSource(source, false)
  assert.match(result.error ?? '', /timed out/)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(disconnected, true)
})

test('status reflects the live pointer, backup and real calendar days without rewriting unchanged files', async (t) => {
  const { writeStatus, inspectStatus } = await import('../src/data/publication-status')
  const { stat, symlink } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'weekly-status-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const pointer = join(root, 'web')
  const layout = { dataRoot: root, exchangeRoot: root, pointer, environment: 'stage' as const }
  const now = new Date('2026-12-15T16:53:21Z')
  const day = '2026-12-16'
  await mkdir(join(root, 'snapshots'))
  await mkdir(join(root, 'issues'))
  await mkdir(join(root, 'release/site'), { recursive: true })
  await symlink(join(root, 'release/site'), pointer)
  await writeFile(join(root, 'release/release.json'), JSON.stringify({ issueNumber: 21 }))
  await writeFile(join(root, 'issues/021.json'), JSON.stringify({
    number: 21,
    endDate: '2026-12-13T15:59:59.999Z',
    stats: { translated: true },
    sections: ['private'],
  }))
  const file = join(root, 'collect/receipts/status.json')
  await writeStatus(layout, now, root)
  const load = async () => JSON.parse(await readFile(file, 'utf8'))
  const before = await load()
  assert.equal(inspectStatus(before, now).collected, false)
  assert.deepEqual(inspectStatus(before, now).alerts, ['missing snapshot 2026-12-15', 'missing backup 2026-12-15'])
  await writeFile(join(root, 'snapshots', `${day}.json`), '{}')
  await mkdir(join(root, 'stage/2026-12-16'), { recursive: true })
  await writeFile(join(root, 'stage/2026-12-16/manifest.json'), '{}')
  await writeFile(join(root, 'stage/2026-12-16/data.tar.gz'), 'verified')
  const later = new Date('2026-12-16T10:13:51Z')
  await writeStatus(layout, later, root)
  assert.equal(inspectStatus(await load(), later).collected, true)
  assert.deepEqual(inspectStatus(await load(), later).alerts, ['missing snapshot 2026-12-15'])
  assert.doesNotMatch(await readFile(file, 'utf8'), /private/)
  const inode = (await stat(file)).ino
  await writeStatus(layout, later, root)
  assert.equal((await stat(file)).ino, inode)
  await writeFile(file, '{')
  await writeStatus(layout, later, root)
  assert.equal(inspectStatus(await load(), later).collected, true)
  assert.throws(() => inspectStatus(before, new Date('2026-12-16T16:00:00Z')), /status/i)
  assert.throws(() => inspectStatus({ ...before, collected: 'false' }, now), /status/i)
  assert.throws(() => inspectStatus(undefined, now), /status/i)
})

test('publication alarms respect Monday grace, report overdue issues and distinguish degraded translations', async () => {
  const { inspectStatus } = await import('../src/data/publication-status')
  const status = {
    day: '2026-12-21',
    collected: true,
    yesterday: true,
    backup: '2026-12-21',
    issue: 21,
    end: '2026-12-13T15:59:59.999Z',
    translated: true,
  }
  assert.deepEqual(inspectStatus(status, new Date('2026-12-21T14:55:30Z')).alerts, [])
  const next = { ...status, day: '2026-12-22' }
  const now = new Date('2026-12-21T16:23:00Z')
  assert.deepEqual(inspectStatus(next, now).alerts, ['overdue publication 2026-12-20'])
  const published = { ...next, issue: 22, end: '2026-12-20T15:59:59.999Z' }
  assert.deepEqual(inspectStatus(published, now).alerts, [])
  assert.deepEqual(inspectStatus({ ...published, translated: false }, now).alerts, ['incomplete translation #22'])
})

test('collection skips an archived day, rechecks across midnight and reports gaps after delivery', async () => {
  const { collectIfNeeded } = await import('../scripts/collect-if-needed')
  const events: string[] = []
  const snapshotAt = (time: string) => async () => {
    events.push('fetch')
    return { ...snapshot, collectedAt: time }
  }
  const send = async () => {
    events.push('send')
  }
  const before = new Date('2026-12-15T15:59:58Z')
  const first = { day: '2026-12-15', collected: false, yesterday: false, backup: '2026-12-15', issue: 21, end: '2026-12-13T15:59:59.999Z', translated: true }
  const second = { ...first, day: '2026-12-16', collected: true }
  const read = async () => {
    events.push('read')
    return events.length === 1 ? first : second
  }
  const result = await collectIfNeeded(before, read, snapshotAt('2026-12-15T16:00:07Z'), send)
  assert.deepEqual(events, ['read', 'fetch', 'read'])
  assert.deepEqual(result, ['missing snapshot 2026-12-15'])
  events.length = 0
  await collectIfNeeded(new Date('2026-12-15T16:53:21Z'), async () => second, snapshotAt('unused'), send)
  assert.deepEqual(events, [])
  const alerts = await collectIfNeeded(before, read, snapshotAt(before.toISOString()), send)
  assert.deepEqual(events, ['read', 'fetch', 'send'])
  assert.deepEqual(alerts, ['missing snapshot 2026-12-14'])
})

test('a manual Friday issue is current and Monday resumes from its exact cutoff', async (t) => {
  const { inspectStatus } = await import('../src/data/publication-status')
  const { nextIssueWindow } = await import('../src/data/publish-window')
  const end = '2026-12-25T03:13:21.946Z'
  const status = { day: '2026-12-25', collected: true, yesterday: true, backup: '2026-12-25', issue: 23, end, translated: true }
  const now = new Date('2026-12-25T06:50:00Z')
  assert.deepEqual(inspectStatus(status, now).alerts, [])
  assert.throws(() => inspectStatus({ ...status, end: '2026-12-26T00:00:00.000Z' }, now), /Future/)
  const root = await mkdtemp(join(tmpdir(), 'weekly-manual-'))
  const previous = process.env.AI_WEEKLY_DATA_DIR
  t.after(async () => {
    if (previous === undefined)
      delete process.env.AI_WEEKLY_DATA_DIR
    else
      process.env.AI_WEEKLY_DATA_DIR = previous
    await rm(root, { recursive: true, force: true })
  })
  process.env.AI_WEEKLY_DATA_DIR = root
  await mkdir(join(root, 'issues'))
  await writeFile(join(root, 'issues/023.json'), JSON.stringify({ number: 23, endDate: end }))
  assert.deepEqual(await nextIssueWindow(new Date('2026-12-28T00:23:00Z')), {
    number: 24,
    window: { start: end, end: '2026-12-27T15:59:59.999Z' },
  })
  const tuesday = { ...status, day: '2026-12-29', backup: '2026-12-28' }
  assert.deepEqual(inspectStatus(tuesday, new Date('2026-12-28T16:23:00Z')).alerts, ['overdue publication 2026-12-27'])
})

test('midnight collection waits for the intake tick and refuses a permanently stale receipt', async () => {
  const { collectIfNeeded } = await import('../scripts/collect-if-needed')
  const old = { day: '2026-12-15', collected: false, yesterday: true, backup: '2026-12-15', issue: 21, end: '2026-12-13T15:59:59.999Z', translated: true }
  const before = new Date('2026-12-15T15:59:58Z')
  const capture = async () => ({ ...snapshot, collectedAt: '2026-12-15T16:00:07Z' })
  let reads = 0
  let sent = 0
  const send = async () => {
    sent++
  }
  const read = async () => ++reads < 3 ? old : { ...old, day: '2026-12-16' }
  let waits = 0
  const wait = async () => {
    waits++
  }
  await collectIfNeeded(before, read, capture, send, wait)
  assert.equal(sent, 1)
  assert.equal(waits, 1)
  await assert.rejects(collectIfNeeded(before, async () => old, capture, send, wait), /stale/)
  assert.equal(sent, 1)
  assert.equal(waits, 3)
})

test('SFTP errors keep connection details out of logs and JSON', async () => {
  const { inspect } = await import('node:util')
  const { TransferError } = await import('../scripts/sftp')
  const detail = 'ssh: connect to host demo.invalid port 1234'
  const error = new TransferError(detail)
  assert.equal(error.detail, detail)
  assert.doesNotMatch(inspect(error), /demo\.invalid/)
  assert.doesNotMatch(JSON.stringify(error), /demo\.invalid/)
})

test('production declines expired snapshots after receipt expiry but accepts missed windows', async (t) => {
  const { createPacket, jsonBytes, writePacket } = await import('../src/data/exchange')
  const { receiveExchange } = await import('../src/data/exchange-server')
  const root = await mkdtemp(join(tmpdir(), 'weekly-replay-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const layout = {
    dataRoot: join(root, 'data'),
    exchangeRoot: join(root, 'exchange'),
    stateRoot: join(root, 'state'),
    environment: 'production' as const,
    pointer: join(root, 'live', 'ai-news-digest'),
  }
  const inbox = join(layout.exchangeRoot, 'collect', 'inbox')
  const receipts = join(layout.exchangeRoot, 'collect', 'receipts')
  await mkdir(receipts, { recursive: true })
  const date = '2026-12-14'
  await mkdir(layout.pointer, { recursive: true })
  await mkdir(join(layout.dataRoot, 'issues'), { recursive: true })
  await writeFile(join(receipts, 'status.json'), JSON.stringify({ end: '2026-12-01T00:00:00.000Z' }))
  const submit = async (id: string, end: string) => {
    const bytes = jsonBytes({ number: 21, endDate: end })
    const { checksum } = await import('../src/data/exchange')
    await writeFile(join(layout.dataRoot, 'issues/021.json'), bytes)
    await writeFile(join(root, 'live/release.json'), JSON.stringify({ issueNumber: 21, files: [{ file: '021.json', sha256: checksum(bytes) }] }))
    await writePacket(inbox, createPacket('snapshot', id, jsonBytes(snapshot), date))
    await receiveExchange(layout, () => new Date('2027-01-12T00:00:00Z'))
    return JSON.parse(await readFile(join(receipts, `${id}.json`), 'utf8')).status
  }
  assert.equal(await submit('expired', '2026-12-16T15:59:59.999Z'), 'rejected')
  await assert.rejects(readFile(join(layout.dataRoot, 'snapshots', `${date}.json`)), { code: 'ENOENT' })
  await rm(join(receipts, 'status.json'))
  assert.equal(await submit('buffer', '2026-12-15T15:59:59.999Z'), 'accepted')
  assert.equal(await submit('retry', '2026-12-13T15:59:59.999Z'), 'duplicate')
  await rm(join(root, 'live/release.json'))
  const ready = await writePacket(inbox, createPacket('snapshot', 'unknown', jsonBytes(snapshot), date))
  await assert.rejects(receiveExchange(layout, () => new Date('2027-01-12T00:00:00Z')))
  assert.ok(await readFile(join(root, 'state/intake/collect/unknown.ready/manifest.json')))
  assert.ok(ready.endsWith('unknown.ready'))
})
