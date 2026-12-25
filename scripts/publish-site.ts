import type { PendingIssue } from '../src/data/offline-issue'
import type { ServerLayout } from '../src/data/server-layout'
import { execFile } from 'node:child_process'
import { readdir, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { assembleIssue } from '../src/data/assemble-issue'
import { cstDateStamp, listIssueNumbers, readIssue } from '../src/data/content-store'
import { createPacket, jsonBytes, writePacket } from '../src/data/exchange'
import { probeIssue } from '../src/data/exchange-probe'
import { pendingPath, readOptionalJson, receiveExchange } from '../src/data/exchange-server'
import { hasCode, writeAtomic } from '../src/data/file-io'
import { createPending, freezeIssue } from '../src/data/offline-issue'
import { translationDeadline, writeStatus } from '../src/data/publication-status'
import { publishOffline } from '../src/data/publish-offline'
import { nextIssueWindow } from '../src/data/publish-window'
import { serverLayout } from '../src/data/server-layout'

const layout = serverLayout()
const requests = join(layout.exchangeRoot, 'translate', 'requests')
const day = 24 * 60 * 60 * 1000
const run = promisify(execFile)

async function build(dataRoot: string, site: string): Promise<void> {
  const pnpm = process.env.AI_WEEKLY_PNPM
  if (!pnpm || !isAbsolute(pnpm))
    throw new Error('Configure AI_WEEKLY_PNPM with the offline pnpm executable')
  const { stdout } = await run(pnpm, ['build'], {
    env: { ...process.env, AI_WEEKLY_DATA_DIR: dataRoot, AI_WEEKLY_DIST_DIR: site, CI: 'true' },
    maxBuffer: 4 * 1024 * 1024,
    timeout: 8 * 60 * 1000,
  })
  // 构建耗时和页面数用于验收，构建的正文留在生成目录。
  for (const line of stdout.split('\n')) {
    if (/pages have been generated|\bbuilt in\b/.test(line))
      console.log(line.trim())
  }
}

async function logMissingSnapshots(server: ServerLayout, start: string, end: string): Promise<void> {
  const files = await readdir(join(server.dataRoot, 'snapshots')).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT'))
      return []
    throw error
  })
  const available = new Set(files)
  const missing = []
  for (let time = Date.parse(start) + 1; time <= Date.parse(end); time += day) {
    const date = cstDateStamp(new Date(time))
    if (!available.has(`${date}.json`))
      missing.push(date)
  }
  if (missing.length)
    console.warn(`[publish] missing snapshots: ${missing.join(', ')}`)
}

async function save(pending: PendingIssue): Promise<void> {
  await writeAtomic(pendingPath(layout), jsonBytes(pending))
}

async function offer(pending: PendingIssue): Promise<void> {
  const bytes = jsonBytes(pending.request)
  await writePacket(requests, createPacket('translation-request', pending.requestId, bytes))
}

async function clearPending(pending: PendingIssue): Promise<void> {
  await rm(join(requests, `${pending.requestId}.ready`), { recursive: true, force: true })
  await rm(pendingPath(layout))
}

async function advance(pending: PendingIssue, now: Date): Promise<void> {
  if (pending.probe) {
    if (!pending.frozenIssue)
      await offer(pending)
    return
  }
  const candidate = freezeIssue(pending, now)
  if (!candidate) {
    await offer(pending)
    return
  }
  if (pending.buildRetryAt && now.toISOString() < pending.buildRetryAt)
    return
  // 构建前保存成品和重试时间，进程中断后仍可重试同一份字节。
  pending.buildRetryAt = new Date(now.getTime() + 5 * 60 * 1000).toISOString()
  await save(pending)
  const release = await publishOffline(layout, candidate, build)
  await rm(join(requests, `${pending.requestId}.ready`), { recursive: true, force: true })
  await rm(pendingPath(layout))
  console.log(`[publish] issue ${candidate.number}, release ${release}`)
}

async function prepare(now: Date): Promise<PendingIssue | undefined> {
  const { number, window } = await nextIssueWindow(now)
  if (window.start >= window.end) {
    console.log('[publish] the current window is already archived')
    return
  }
  await logMissingSnapshots(layout, window.start, window.end)
  const issue = await assembleIssue({ number, window, skipTranslation: true })
  if (!issue.stats.published)
    throw new Error('No selected items in the publication window')
  const deadline = translationDeadline(window.end)
  const pending = createPending(issue, deadline)
  await save(pending)
  console.log(`[publish] prepared issue ${number}, ${issue.stats.published} selected items, deadline ${deadline}`)
  return pending
}

const mode = process.argv[2]
const pending = await readOptionalJson<PendingIssue>(pendingPath(layout))
if (mode === 'prepare' || mode === 'advance') {
  await receiveExchange(layout)
  const now = new Date()
  let current = await readOptionalJson<PendingIssue>(pendingPath(layout))
  if (current?.probe && now.toISOString() >= current.request.deadline) {
    await clearPending(current)
    current = undefined
  }
  current ??= mode === 'prepare' ? await prepare(now) : undefined
  if (current)
    await advance(current, now)
  await writeStatus(layout, new Date())
}
else if (mode === 'rebuild-archived') {
  if (pending)
    throw new Error('Finish the pending issue before rebuilding the archived one')
  const [number] = await listIssueNumbers()
  const issue = number && await readIssue(number)
  if (!issue)
    throw new Error('The issue archive is empty')
  const release = await publishOffline(layout, issue, build, { archived: true })
  console.log(`[publish] rebuilt archived issue ${number}, release ${release}`)
}
else if ((mode === 'probe' || mode === 'clear-probe') && layout.environment === 'stage') {
  if (pending && !pending.probe)
    throw new Error('A real issue is pending in staging')
  if (mode === 'clear-probe') {
    if (pending) {
      await rm(join(requests, `${pending.requestId}.ready`), { recursive: true, force: true })
      await rm(pendingPath(layout))
    }
  }
  else {
    const candidate = pending ?? createPending(probeIssue, new Date(Date.now() + 60 * 60 * 1000).toISOString())
    candidate.probe = true
    await save(candidate)
    await offer(candidate)
    console.log(`[probe] synthetic translation request ${candidate.requestId}`)
  }
}
else {
  throw new Error('Expected prepare, advance, rebuild-archived or the stage-only probe commands')
}
