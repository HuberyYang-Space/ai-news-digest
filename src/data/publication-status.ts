import type { ServerLayout } from './server-layout'
import type { Issue } from './types'
import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { lastCompleteWeek } from './build-issue'
import { cstDateStamp } from './content-store'
import { isoDate } from './exchange'
import { readOptionalJson } from './exchange-server'
import { hasCode, jsonBytes, writeAtomic } from './file-io'

const dayMs = 86400000

export function translationDeadline(end: string): string {
  // end 是北京时间周日最后一毫秒，与作业实际启动时间无关。
  return new Date(Date.parse(end) + 1 + (23 * 60 + 53) * 60000).toISOString()
}

async function present(path: string): Promise<boolean> {
  try {
    const info = await stat(path)
    return info.isFile() && info.size > 0
  }
  catch (error) {
    if (hasCode(error, 'ENOENT'))
      return false
    throw error
  }
}

type Layout = Pick<ServerLayout, 'environment' | 'pointer' | 'dataRoot' | 'exchangeRoot'>

export async function writeStatus(layout: Layout, now: Date, backups = process.env.AI_WEEKLY_BACKUP_DIR ?? '/var/backups/ai-weekly') {
  const day = cstDateStamp(now)
  const yesterday = cstDateStamp(new Date(now.getTime() - dayMs))
  const snapshot = (date: string) => present(join(layout.dataRoot, 'snapshots', `${date}.json`))
  let backup = ''
  for (const date of [day, yesterday]) {
    const path = join(backups, layout.environment, date)
    if (await present(join(path, 'manifest.json')) && await present(join(path, 'data.tar.gz'))) {
      backup = date
      break
    }
  }

  // 只认实际切换到的版本，避免入档后构建或切换中断时误报成功。
  const release = dirname(await realpath(layout.pointer))
  const manifest = await readOptionalJson<{ issueNumber: number }>(join(release, 'release.json'))
  if (!manifest || !Number.isSafeInteger(manifest.issueNumber))
    throw new Error('Missing release metadata')
  const filename = `${String(manifest.issueNumber).padStart(3, '0')}.json`
  const issue = await readOptionalJson<Issue>(join(layout.dataRoot, 'issues', filename))
  if (issue?.number !== manifest.issueNumber)
    throw new Error('Missing published issue')
  const status = {
    day,
    collected: await snapshot(day),
    yesterday: await snapshot(yesterday),
    backup,
    issue: issue.number,
    end: issue.endDate,
    translated: issue.stats.translated,
  }
  const file = join(layout.exchangeRoot, 'collect', 'receipts', 'status.json')
  const bytes = jsonBytes(status)
  try {
    if ((await readFile(file)).equals(bytes))
      return
  }
  catch (error) {
    if (!hasCode(error, 'ENOENT'))
      throw error
  }
  await writeAtomic(file, bytes)
}

export function inspectStatus(status: Record<string, unknown> | undefined, now: Date) {
  const day = cstDateStamp(now)
  const yesterday = cstDateStamp(new Date(now.getTime() - dayMs))
  if (!status || status.day !== day || typeof status.collected !== 'boolean'
    || typeof status.yesterday !== 'boolean' || typeof status.translated !== 'boolean'
    || typeof status.issue !== 'number' || !Number.isSafeInteger(status.issue) || status.issue < 1
    || typeof status.backup !== 'string' || !['', day, yesterday].includes(status.backup)) {
    throw new Error('Missing, invalid or stale publication status')
  }
  const end = isoDate(status.end)
  const alerts: string[] = []
  if (!status.yesterday)
    alerts.push(`missing snapshot ${yesterday}`)
  // 日备份 11:23 开始，留一小时容错。
  const due = now.getTime() >= Date.parse(`${day}T12:23:00+08:00`) ? day : yesterday
  if (status.backup < due)
    alerts.push(`missing backup ${due}`)

  const week = lastCompleteWeek(now)
  // 周中手动出刊可以覆盖本周已过去的时段，周一仍检查剩余窗口。
  if (end > now.toISOString())
    throw new Error('Future issue in publication status')
  if (now.toISOString() >= translationDeadline(week.end) && end < week.end)
    alerts.push(`overdue publication ${cstDateStamp(new Date(week.end))}`)
  // 降级仅在周二提示，避免整周重复打扰。
  if (!status.translated && end === week.end && new Date(day).getUTCDay() === 2)
    alerts.push(`incomplete translation #${status.issue}`)
  return { collected: status.collected, alerts }
}
