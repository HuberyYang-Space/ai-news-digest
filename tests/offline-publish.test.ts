import type { Issue } from '../src/data/types'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
// eslint-disable-next-line test/no-import-node-test -- 本项目的回归用例使用 Node 内置运行器。
import { test } from 'node:test'

const issue: Issue = {
  number: 21,
  startDate: '2026-12-06T15:59:59.999Z',
  endDate: '2026-12-13T15:59:59.999Z',
  dateLabel: '12 月第二周',
  publishedAt: '2026-12-14T00:23:00.000Z',
  sections: ['Lab', 'Media'].map(category => ({
    category,
    items: [{
      title: 'Original',
      titleZh: 'Original',
      description: '',
      descriptionZh: '',
      link: 'https://example.org/',
      source: 'Example',
      alsoReportedBy: [],
      formattedDate: '12 月 13 日',
    }],
  })),
  stats: { collected: 2, published: 2, sourceCount: 1, translated: false },
}

const deadline = '2026-12-14T02:23:00.000Z'
const first = new Date('2026-12-14T00:43:00.000Z')

test('matching replies are reusable and late replies leave the frozen candidate intact', async () => {
  const { applyTranslation, claimBatch, createPending, freezeIssue } = await import('../src/data/offline-issue')
  const pending = createPending(issue, deadline)
  const request = { requestId: pending.requestId, requestSha256: pending.requestSha256, batchId: '0' }
  const grant = claimBatch(pending, request, 'claim-one', first)
  assert.equal(grant.attempt, 1)
  assert.deepEqual(claimBatch(pending, request, 'claim-one', first), grant)
  const result = { ...request, leaseId: grant.leaseId, status: 'translated', texts: ['译文', ''] }
  assert.throws(() => applyTranslation(pending, { ...result, requestSha256: 'wrong' }, first), /request/)
  assert.throws(() => applyTranslation(pending, { ...result, texts: ['译文'] }, first), /texts/)
  assert.equal(applyTranslation(pending, result, first), 'accepted')
  assert.equal(applyTranslation(pending, result, first), 'duplicate')
  assert.equal(freezeIssue(pending, first), undefined)

  const final = freezeIssue(pending, new Date(deadline))
  assert.equal(final?.sections[0]?.items[0]?.titleZh, '译文')
  assert.equal(final?.sections[1]?.items[0]?.titleZh, 'Original')
  assert.equal(final?.stats.translated, false)
  assert.throws(() => claimBatch(pending, { ...request, batchId: '1' }, 'claim-late', new Date(deadline)), /closed/)
  assert.deepEqual(freezeIssue(pending, new Date('2026-12-15T00:00:00.000Z')), final)
})

test('a batch accepts at most three different claims and respects Retry-After and expiry', async () => {
  const { applyTranslation, claimBatch, createPending } = await import('../src/data/offline-issue')
  const pending = createPending(issue, deadline)
  const request = { requestId: pending.requestId, requestSha256: pending.requestSha256, batchId: '0' }
  const firstGrant = claimBatch(pending, request, 'claim-one', first)
  assert.throws(() => claimBatch(pending, request, 'claim-overlap', first), /active/)
  const retryAt = '2026-12-14T01:20:00.000Z'
  applyTranslation(pending, { ...request, leaseId: firstGrant.leaseId, status: 'retryable', retryAt }, first)
  assert.throws(() => claimBatch(pending, request, 'claim-early', new Date('2026-12-14T01:10:00.000Z')), /backoff/)
  const second = claimBatch(pending, request, 'claim-two', new Date('2026-12-14T01:23:00.000Z'))
  const later = new Date('2026-12-14T01:43:00.000Z')
  assert.throws(() => applyTranslation(pending, { ...request, leaseId: second.leaseId, status: 'translated', texts: ['迟到', ''] }, later), /expired/)
  assert.equal(claimBatch(pending, request, 'claim-three', later).attempt, 3)
  assert.throws(() => claimBatch(pending, request, 'claim-four', new Date('2026-12-14T02:00:00.000Z')), /attempt limit/)
})

test('failed builds keep the old version and a retry after archive commit reuses the same issue', async (t) => {
  const { publishOffline } = await import('../src/data/publish-offline')
  const root = await mkdtemp(join(tmpdir(), 'weekly-publish-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dataRoot = join(root, 'data')
  const pointer = join(root, 'web', 'ai-news-digest')
  const previous = join(root, 'previous')
  await mkdir(previous, { recursive: true })
  await mkdir(dirname(pointer), { recursive: true })
  await symlink(previous, pointer)
  const layout = {
    dataRoot,
    stateRoot: join(root, 'state'),
    workDir: join(root, 'work'),
    releasesDir: join(root, 'releases'),
    pointer,
    codeVersion: 'fixture',
  }

  await assert.rejects(publishOffline(layout, issue, async () => {
    throw new Error('build failure')
  }), /build failure/)
  assert.equal(await readlink(pointer), previous)
  await assert.rejects(readFile(join(dataRoot, 'issues', '021.json')), { code: 'ENOENT' })

  // 用普通目录模拟发布指针无法替换，验收归档成功后的续跑。
  await rm(pointer)
  await mkdir(pointer)
  let builds = 0
  const build = async (_data: string, output: string) => {
    builds++
    for (const path of ['index.html', 'issues/index.html', 'issues/21/index.html']) {
      const file = join(output, path)
      await mkdir(dirname(file), { recursive: true })
      const title = path === 'issues/index.html' ? '往期 — AI 周刊' : 'AI 周刊 第 21 期'
      await writeFile(file, `<title>${title}</title><script src="/ai-news-digest/assets/app.js"></script>`)
    }
    await mkdir(join(output, 'assets'))
    await writeFile(join(output, 'assets', 'app.js'), 'void 0')
  }
  await assert.rejects(publishOffline(layout, issue, build))
  const saved = await readFile(join(dataRoot, 'issues', '021.json'))
  await rm(pointer, { recursive: true })
  await publishOffline(layout, issue, build)
  assert.equal(builds, 1)
  assert.deepEqual(await readFile(join(dataRoot, 'issues', '021.json')), saved)
  assert.match(await readFile(join(pointer, 'issues', '21', 'index.html'), 'utf8'), /第 21 期/)
  const marker = join(layout.stateRoot, 'previous-release.json')
  const initial = await readlink(pointer)
  layout.codeVersion = 'updated'
  const next = await publishOffline(layout, issue, build)
  const pair = await readFile(marker, 'utf8')
  assert.deepEqual(JSON.parse(pair), { previous: basename(dirname(initial)), current: basename(next) })
  await publishOffline(layout, issue, build)
  assert.equal(await readFile(marker, 'utf8'), pair)
  await rm(pointer)
  await symlink(initial, pointer)
  layout.codeVersion = 'manual-rollback'
  await publishOffline(layout, issue, build)
  assert.equal(JSON.parse(await readFile(marker, 'utf8')).previous, basename(dirname(initial)))
  await rm(pointer)
  await publishOffline(layout, issue, build)
  await assert.rejects(readFile(marker), { code: 'ENOENT' })
})

test('late Monday runs still claim batches until the 23:53 Shanghai cutoff', async () => {
  const { claimBatch, createPending, freezeIssue } = await import('../src/data/offline-issue')
  const { translationDeadline } = await import('../src/data/publication-status')
  for (const [end, firstRun, cutoff] of [
    ['2026-12-13T15:59:59.999Z', '2026-12-14T14:55:30Z', '2026-12-14T15:53:00.000Z'],
    ['2026-12-20T15:59:59.999Z', '2026-12-21T06:20:01Z', '2026-12-21T15:53:00.000Z'],
  ]) {
    const pending = createPending({ ...issue, endDate: end }, translationDeadline(end))
    assert.equal(pending.request.deadline, cutoff)
    assert.equal(freezeIssue(pending, new Date(firstRun)), undefined)
    const input = { requestId: pending.requestId, requestSha256: pending.requestSha256, batchId: '0' }
    assert.equal(claimBatch(pending, input, 'late', new Date(firstRun)).attempt, 1)
    assert.throws(() => claimBatch(pending, input, 'closed', new Date(cutoff)), /closed/)
    assert.equal(freezeIssue(pending, new Date(cutoff))?.stats.translated, false)
  }
})
