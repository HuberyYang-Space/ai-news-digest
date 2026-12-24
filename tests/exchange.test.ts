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
