import type { Snapshot } from '../src/data/types'
import { setTimeout } from 'node:timers/promises'
import { cstDateStamp } from '../src/data/content-store'
import { inspectStatus } from '../src/data/publication-status'

export async function collectIfNeeded(
  now: Date,
  read: () => Promise<Record<string, unknown> | undefined>,
  fetch: () => Promise<Snapshot>,
  send: (snapshot: Snapshot) => Promise<void>,
  wait: () => Promise<void> = () => setTimeout(35000),
): Promise<string[]> {
  async function statusAt(time: Date) {
    let value = await read()
    // 零点的收件轮次可能还没刷新日期。只容忍前一天的状态，最多等一个收件周期。
    const previous = new Date(time.getTime() - 120000)
    const day = cstDateStamp(previous)
    if (day !== cstDateStamp(time)) {
      for (let retry = 0; retry < 2 && value?.day === day; retry++) {
        await wait()
        value = await read()
      }
    }
    return inspectStatus(value, time)
  }

  let status = await statusAt(now)
  if (!status.collected) {
    const snapshot = await fetch()
    const time = new Date(snapshot.collectedAt)
    // 抓取途中过了午夜，以实际完成日期重新核对，不能把新数据补写到昨天。
    if (cstDateStamp(time) !== cstDateStamp(now))
      status = await statusAt(time)
    if (!status.collected) {
      await send(snapshot)
      return status.alerts
    }
  }
  console.log('[collect] snapshot already archived, skipped')
  return status.alerts
}
