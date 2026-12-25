import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { record } from '../src/data/exchange'

const run = promisify(execFile)
const options = { timeout: 20000, maxBuffer: 1024 * 1024, encoding: 'utf8' } as const

export class TransferError extends Error {
  readonly #detail: string

  constructor(detail: string) {
    super('SFTP or SSH operation failed')
    // 仅用于识别预期的拒绝响应，避免未捕获异常打印原始连接参数。
    this.#detail = detail
  }

  get detail(): string {
    return this.#detail
  }
}

export class Sftp {
  constructor(private readonly target: string, private readonly sshOptions: string[]) {}

  async batch(commands: string[], knownHosts?: string): Promise<string> {
    const hostOption = knownHosts ? [`-oUserKnownHostsFile=${knownHosts}`] : []
    return await new Promise((resolve, reject) => {
      const child = execFile('sftp', [
        ...hostOption,
        ...this.sshOptions,
        '-b',
        '-',
        this.target,
      ], options, (error, stdout, stderr) => {
        if (error)
          reject(new TransferError(stderr))
        else
          resolve(stdout)
      })
      // 连接失败时 stdin 可能先关闭，以进程的退出状态为准。
      child.stdin?.on('error', () => {})
      child.stdin?.end(`${commands.join('\n')}\n`)
    })
  }

  async shell(args: string[]): Promise<void> {
    try {
      await run('ssh', [...this.sshOptions, ...args, this.target, 'true'], options)
    }
    catch (error) {
      const failure = error as { stdout?: string, stderr?: string }
      throw new TransferError(`${failure.stdout ?? ''}\n${failure.stderr ?? ''}`)
    }
  }
}

export function sftpPath(path: string): string {
  if (!/^[\w/\u0020.-]+$/.test(path))
    throw new Error('Unsupported path for SFTP batch mode')
  return `"${path}"`
}

export async function retryTransfer<T>(operation: () => Promise<T>): Promise<T> {
  for (const backoff of [30000, 60000]) {
    try {
      return await operation()
    }
    catch (error) {
      if (!(error instanceof TransferError))
        throw error
      await setTimeout(backoff)
    }
  }
  return await operation()
}

export async function readRemoteReceipt(sftp: Sftp, working: string, id: string): Promise<Record<string, unknown> | undefined> {
  const local = join(working, `receipt-${id}.json`)
  try {
    await sftp.batch([`get /receipts/${id}.json ${sftpPath(local)}`])
  }
  catch (error) {
    if (error instanceof TransferError && /not found|no such file/i.test(error.detail))
      return undefined
    throw error
  }
  return record(JSON.parse(await readFile(local, 'utf8')))
}

export async function putParts(sftp: Sftp, directory: string, id: string, promote: boolean): Promise<void> {
  const remote = `/inbox/${id}.part`
  await sftp.batch([
    `-mkdir ${remote}`,
    `put ${sftpPath(join(directory, 'manifest.json'))} ${remote}/manifest.json`,
    `put ${sftpPath(join(directory, 'payload.json'))} ${remote}/payload.json`,
    ...(promote ? [`rename ${remote} /inbox/${id}.ready`] : []),
  ])
}

export async function fetchRequest(sftp: Sftp, directory: string): Promise<void> {
  const remote = `/requests/${directory.slice(dirname(directory).length + 1)}`
  await retryTransfer(() => sftp.batch([
    `get ${remote}/manifest.json ${sftpPath(join(directory, 'manifest.json'))}`,
    `get ${remote}/payload.json ${sftpPath(join(directory, 'payload.json'))}`,
  ]))
}
