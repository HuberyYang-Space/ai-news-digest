import { isAbsolute, resolve } from 'node:path'
import process from 'node:process'

export function resolveContentRoot(): string {
  const configured = process.env.AI_WEEKLY_DATA_DIR
  if (configured === undefined)
    return resolve(process.cwd(), 'content')
  if (!isAbsolute(configured))
    throw new Error('AI_WEEKLY_DATA_DIR must be an absolute path')
  return configured
}
