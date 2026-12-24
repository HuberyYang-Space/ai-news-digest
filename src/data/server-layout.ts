import type { ExchangeLayout } from './exchange-server'
import type { ReleaseLayout } from './publish-offline'
import { isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'

export interface ServerLayout extends ExchangeLayout, ReleaseLayout {
  environment: 'stage' | 'production'
}

export function serverLayout(): ServerLayout {
  const environment = process.env.AI_WEEKLY_ENV
  const home = process.env.AI_WEEKLY_HOME ?? '/srv/ai-weekly'
  const codeVersion = process.env.AI_WEEKLY_CODE_SHA
  if ((environment !== 'stage' && environment !== 'production') || !isAbsolute(home) || resolve(home) === '/')
    throw new Error('Configure AI_WEEKLY_ENV and an absolute AI_WEEKLY_HOME')
  if (!codeVersion || !/^[0-9a-f]{40}$/.test(codeVersion))
    throw new Error('Configure AI_WEEKLY_CODE_SHA with the deployed commit SHA')
  const root = environment === 'stage' ? join(home, 'stage') : home
  const dataRoot = join(root, 'data')
  process.env.AI_WEEKLY_DATA_DIR = dataRoot
  return {
    environment,
    codeVersion,
    dataRoot,
    stateRoot: join(root, 'state'),
    exchangeRoot: join(home, 'exchange', environment),
    workDir: join(root, 'work'),
    releasesDir: join(root, 'releases'),
    pointer: join(root, 'web', 'ai-news-digest'),
  }
}
