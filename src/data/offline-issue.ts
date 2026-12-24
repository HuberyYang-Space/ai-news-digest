import type { Packet } from './exchange'
import type { Issue } from './types'
import { checksum, createPacket, isoDate, jsonBytes, packetData } from './exchange'

interface TranslationBatch {
  batchId: string
  texts: string[]
}

export interface TranslationRequest {
  issueNumber: number
  startDate: string
  endDate: string
  deadline: string
  batches: TranslationBatch[]
}

export interface Grant {
  leaseId: string
  expiresAt: string
  attempt: number
}

interface BatchState {
  grants: (Grant & { resultSha?: string })[]
  texts?: string[]
  terminal?: boolean
  retryAt?: string
}

export interface PendingIssue {
  issue: Issue
  request: TranslationRequest
  requestId: string
  requestSha256: string
  batches: BatchState[]
  frozenIssue?: Issue
  buildRetryAt?: string
  probe?: true
}

const MAX_ATTEMPTS = 3
const LEASE_MS = 5 * 60 * 1000

export function createPending(issue: Issue, deadline: string): PendingIssue {
  const batches = issue.sections.map((section, index) => ({
    batchId: String(index),
    texts: section.items.flatMap(item => [item.title, item.description]),
  }))
  const request = {
    issueNumber: issue.number,
    startDate: issue.startDate,
    endDate: issue.endDate,
    deadline: isoDate(deadline),
    batches,
  }
  const requestSha256 = checksum(jsonBytes(request))
  return {
    issue,
    request,
    requestSha256,
    requestId: `${String(issue.number)}-${requestSha256}`,
    batches: batches.map(batch => ({
      grants: [],
      texts: batch.texts.some(Boolean) ? undefined : batch.texts,
    })),
  }
}

export function translationPacket(pending: PendingIssue): Packet {
  return createPacket('translation-request', pending.requestId, jsonBytes(pending.request))
}

export function parseTranslationRequest(packet: Packet): TranslationRequest {
  if (packet.manifest.kind !== 'translation-request')
    throw new Error('Expected a translation request')
  const payload = packetData(packet)
  const { issueNumber, batches } = payload
  if (typeof issueNumber !== 'number' || !Number.isSafeInteger(issueNumber) || issueNumber < 1
    || packet.manifest.transferId !== `${String(issueNumber)}-${packet.manifest.payloadSha256}`
    || !Array.isArray(batches) || !batches.length) {
    throw new Error('Invalid translation request')
  }
  const startDate = isoDate(payload.startDate)
  const endDate = isoDate(payload.endDate)
  const deadline = isoDate(payload.deadline)
  if (startDate >= endDate || endDate >= deadline)
    throw new Error('Invalid translation request dates')
  const validated = batches.map((batch, index) => {
    if (batch?.batchId !== String(index) || !Array.isArray(batch.texts)
      || !batch.texts.length || batch.texts.length > 24 || batch.texts.length % 2 !== 0
      || !batch.texts.every((text: unknown) => typeof text === 'string')) {
      throw new Error('Invalid translation batch')
    }
    return { batchId: String(index), texts: batch.texts as string[] }
  })
  return { issueNumber, startDate, endDate, deadline, batches: validated }
}

function findBatch(pending: PendingIssue, input: Record<string, unknown>) {
  if (input.requestId !== pending.requestId || input.requestSha256 !== pending.requestSha256)
    throw new Error('Wrong translation request')
  const index = pending.request.batches.findIndex(batch => batch.batchId === input.batchId)
  const state = pending.batches[index]
  const batch = pending.request.batches[index]
  if (!state || !batch)
    throw new Error('Wrong translation batch')
  return { state, batch }
}

export function claimBatch(pending: PendingIssue, input: Record<string, unknown>, leaseId: string, now: Date): Grant {
  const { state } = findBatch(pending, input)
  if (pending.frozenIssue || now.toISOString() >= pending.request.deadline)
    throw new Error('Translation window is closed')
  const existing = state.grants.find(grant => grant.leaseId === leaseId)
  if (existing)
    return { leaseId: existing.leaseId, expiresAt: existing.expiresAt, attempt: existing.attempt }
  if (state.texts || state.terminal)
    throw new Error('Batch is complete')
  if (state.grants.length >= MAX_ATTEMPTS)
    throw new Error('Batch reached the attempt limit')
  const last = state.grants.at(-1)
  if (last && !last.resultSha && now.toISOString() < last.expiresAt)
    throw new Error('Batch has an active lease')
  if (state.retryAt && now.toISOString() < state.retryAt)
    throw new Error('Batch is in backoff')

  const expiresAt = new Date(Math.min(now.getTime() + LEASE_MS, Date.parse(pending.request.deadline))).toISOString()
  const grant = { leaseId, expiresAt, attempt: state.grants.length + 1 }
  state.grants.push(grant)
  return grant
}

export function applyTranslation(pending: PendingIssue, input: Record<string, unknown>, now: Date): 'accepted' | 'duplicate' {
  const { state, batch } = findBatch(pending, input)
  const grant = state.grants.find(grant => grant.leaseId === input.leaseId)
  if (!grant)
    throw new Error('Wrong translation lease')
  const resultSha = checksum(jsonBytes(input))
  if (grant.resultSha) {
    if (grant.resultSha !== resultSha)
      throw new Error('Different translation result for this lease')
    return 'duplicate'
  }
  if (pending.frozenIssue || now.toISOString() >= pending.request.deadline)
    throw new Error('Translation window is closed')
  if (state.grants.at(-1) !== grant || now.toISOString() >= grant.expiresAt)
    throw new Error('Translation lease expired')

  if (input.status === 'translated') {
    const texts = input.texts
    if (!Array.isArray(texts) || texts.length !== batch.texts.length
      || !texts.every((text, index) => typeof text === 'string' && (batch.texts[index] ? Boolean(text.trim()) : text === ''))) {
      throw new Error('Invalid translated texts')
    }
    state.texts = texts
  }
  else if (input.status === 'retryable') {
    const retryAt = input.retryAt === undefined ? now.getTime() : Date.parse(isoDate(input.retryAt))
    const backoff = now.getTime() + (30_000 * 2 ** (grant.attempt - 1))
    state.retryAt = new Date(Math.max(retryAt, backoff)).toISOString()
  }
  else if (input.status === 'terminal') {
    state.terminal = true
  }
  else {
    throw new Error('Unknown translation status')
  }
  grant.resultSha = resultSha
  return 'accepted'
}

export function freezeIssue(pending: PendingIssue, now: Date): Issue | undefined {
  if (pending.frozenIssue)
    return pending.frozenIssue
  if (now.toISOString() < pending.request.deadline && !pending.batches.every(batch => batch.texts))
    return undefined
  const sections = pending.issue.sections.map((section, index) => {
    const texts = pending.batches[index]?.texts
    if (!texts)
      return section
    return {
      ...section,
      items: section.items.map((item, number) => ({
        ...item,
        titleZh: texts[number * 2] ?? item.title,
        descriptionZh: texts[number * 2 + 1] ?? item.description,
      })),
    }
  })
  pending.frozenIssue = {
    ...pending.issue,
    sections,
    publishedAt: now.toISOString(),
    stats: {
      ...pending.issue.stats,
      translated: sections.length > 0 && pending.batches.every(batch => batch.texts),
    },
  }
  return pending.frozenIssue
}
