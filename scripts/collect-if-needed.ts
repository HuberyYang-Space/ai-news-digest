import type { Snapshot } from '../src/data/types'
import { cstDateStamp } from '../src/data/content-store'
import { inspectStatus } from '../src/data/publication-status'

export async function collectIfNeeded(
  now: Date,
  read: () => Promise<Record<string, unknown> | undefined>,
  fetch: () => Promise<Snapshot>,
  send: (snapshot: Snapshot) => Promise<void>,
): Promise<string[]> {
  let status = inspectStatus(await read(), now)
  if (!status.collected) {
    const snapshot = await fetch()
    const time = new Date(snapshot.collectedAt)
    // 抓取途中过了午夜，以实际完成日期重新核对，不能把新数据补写到昨天。
    if (cstDateStamp(time) !== cstDateStamp(now))
      status = inspectStatus(await read(), time)
    if (!status.collected) {
      await send(snapshot)
      return status.alerts
    }
  }
  console.log('[collect] snapshot already archived, skipped')
  return status.alerts
}
