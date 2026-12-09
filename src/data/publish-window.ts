import type { DateWindow } from './build-issue'
import { lastCompleteWeek } from './build-issue'
import { listIssueNumbers, readIssue } from './content-store'

export async function nextIssueWindow(reference?: Date): Promise<{ number: number, window: DateWindow }> {
  const week = lastCompleteWeek(reference)
  const [latest] = await listIssueNumbers()
  if (latest === undefined)
    return { number: 1, window: week }

  // 接着上一期继续，定时任务漏跑时也能覆盖中间的窗口。
  const previous = await readIssue(latest)
  return { number: latest + 1, window: previous ? { start: previous.endDate, end: week.end } : week }
}
