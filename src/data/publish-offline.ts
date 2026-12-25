import type { Buffer } from 'node:buffer'
import type { Issue } from './types'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { checksum } from './exchange'
import { hasCode, jsonBytes, writeAtomic, writeOnce } from './file-io'

export interface ReleaseLayout {
  dataRoot: string
  stateRoot: string
  workDir: string
  releasesDir: string
  pointer: string
  codeVersion: string
}

async function validateSite(directory: string, latest: number, numbers: number[]): Promise<void> {
  const routes = [
    ['index.html', `AI 周刊 第 ${latest} 期`],
    ['issues/index.html', '往期'],
    ...numbers.map(number => [`issues/${number}/index.html`, `AI 周刊 第 ${number} 期`]),
  ] as const
  const assets = new Set<string>()
  for (const [route, title] of routes) {
    const html = await readFile(join(directory, route), 'utf8')
    if (!html.includes(title))
      throw new Error(`Unexpected title in ${route}`)
    for (const match of html.matchAll(/["']\/ai-news-digest\/(assets\/[\w.-]+\.(?:js|css))["']/gi)) {
      if (match[1])
        assets.add(match[1])
    }
  }
  if (!assets.size)
    throw new Error('Published HTML is missing assets')
  for (const asset of assets) {
    const file = await stat(join(directory, asset))
    if (!file.isFile() || !file.size)
      throw new Error(`Missing static asset ${asset}`)
  }
}

async function grantStaticRead(directory: string): Promise<void> {
  await chmod(directory, 0o755)
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory())
      await grantStaticRead(path)
    else if (entry.isFile())
      await chmod(path, 0o644)
    else
      throw new Error('Unexpected entry in the static build')
  }
}

async function activate(pointer: string, site: string): Promise<void> {
  await mkdir(dirname(pointer), { recursive: true })
  const temporary = `${pointer}.${randomUUID()}.part`
  try {
    await symlink(site, temporary)
    await rename(temporary, pointer)
  }
  finally {
    await rm(temporary, { force: true })
  }
  if (await readlink(pointer) !== site)
    throw new Error('Unexpected publication pointer')
}

export async function publishOffline(
  layout: ReleaseLayout,
  issue: Issue,
  build: (dataRoot: string, site: string) => Promise<void>,
  options: { archived?: boolean } = {},
): Promise<string> {
  const dataIssues = join(layout.dataRoot, 'issues')
  const filename = `${String(issue.number).padStart(3, '0')}.json`
  const candidateBytes = jsonBytes(issue)
  const archive = new Map<string, Buffer>()
  await mkdir(dataIssues, { recursive: true })
  for (const file of (await readdir(dataIssues)).sort()) {
    if (/^\d+\.json$/.test(file))
      archive.set(file, await readFile(join(dataIssues, file)))
  }
  const existing = archive.get(filename)
  if (options.archived && !existing)
    throw new Error('The archived issue is missing')
  if (!options.archived && existing && !existing.equals(candidateBytes))
    throw new Error('A different issue is already archived with this number')
  const issueBytes = options.archived ? existing! : candidateBytes
  archive.set(filename, issueBytes)
  const names = [...archive.keys()].sort()
  const numbers = names.map(file => Number.parseInt(file, 10)).sort((a, b) => a - b)
  if (numbers.at(-1) !== issue.number)
    throw new Error('A newer issue is already archived')

  const manifest = jsonBytes({
    issueNumber: issue.number,
    codeVersion: layout.codeVersion,
    files: names.map(file => ({ file, sha256: checksum(archive.get(file)!) })),
  })
  const release = join(layout.releasesDir, `${String(issue.number)}-${checksum(manifest).slice(0, 20)}`)
  const site = join(release, 'ai-news-digest')
  const manifestPath = join(release, 'release.json')
  const savedManifest = await readFile(manifestPath).catch((error: unknown) => {
    if (!hasCode(error, 'ENOENT'))
      throw error
    return undefined
  })

  if (savedManifest) {
    if (!savedManifest.equals(manifest))
      throw new Error('Unexpected release manifest')
    await validateSite(site, issue.number, numbers)
  }
  else {
    await mkdir(layout.workDir, { recursive: true })
    await mkdir(layout.releasesDir, { recursive: true })
    const temporary = await mkdtemp(join(layout.workDir, 'publish-'))
    try {
      const buildData = join(temporary, 'data')
      await mkdir(join(buildData, 'issues'), { recursive: true })
      for (const [file, bytes] of archive)
        await writeFile(join(buildData, 'issues', file), bytes)
      const buildRelease = join(temporary, 'release')
      const buildSite = join(buildRelease, 'ai-news-digest')
      await mkdir(buildRelease)
      await build(buildData, buildSite)
      await validateSite(buildSite, issue.number, numbers)
      await grantStaticRead(buildSite)
      await chmod(buildRelease, 0o751)
      await writeFile(join(buildRelease, 'release.json'), manifest)
      await rename(buildRelease, release)
    }
    finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }

  // 文件已入档但指针未切换时，重跑使用相同成品和版本。
  await writeOnce(join(dataIssues, filename), issueBytes, 'A different issue is already archived with this number')
  // 记录真实切换关系。同版本重试不覆盖上版，切换中断时清理端按目标不匹配跳过。
  const record = join(layout.stateRoot, 'previous-release.json')
  try {
    const previous = await readlink(layout.pointer)
    if (previous !== site) {
      const pair = { previous: basename(dirname(previous)), current: basename(release) }
      await writeAtomic(record, jsonBytes(pair))
    }
  }
  catch (error) {
    await rm(record, { force: true }).catch(() => console.warn('[publish] cannot invalidate previous release record'))
    if (!hasCode(error, 'ENOENT'))
      console.warn('[publish] previous release unavailable, check retention before pruning')
  }
  await activate(layout.pointer, site)
  return release
}
