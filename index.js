/**
 * dsh-rewind — Host half.
 *
 * Records one durable checkpoint of a Session's working tree at the start of
 * every top-level turn, as a commit anchored under `refs/dsh-rewind/`. The
 * commit is built through a scratch index, so the repository's own index,
 * work tree, and branch refs are never touched; only loose objects and the
 * namespaced ref are added.
 *
 * Serves two POST methods over `/dsh-rewind/api`:
 *   preview  { sessionId, turn }            -> { available, files }
 *   restart  { sessionId, turn, revert }    -> { childId, reverted }
 *
 * `restart` reverts the listed paths to the checkpoint and forks the session
 * at the event immediately before the turn's `turn/start`.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** Stable Loader identity. */
export const name = 'dsh-rewind'

/** Host capabilities this plugin needs. */
export const inject = ['subprocess', 'webServer', 'connection', 'sessions']

/** Ref namespace this plugin owns. */
const REF_PREFIX = 'refs/dsh-rewind'
/** Milliseconds one git command may run before it is abandoned. */
const GIT_TIMEOUT_MS = 60_000
/** Files one restart may touch; the preview still reports every path. */
const MAX_FILES = 500
/** Maximum JSON request body in bytes. */
const BODY_LIMIT = 64 * 1024
/** Fixed identity so commit-tree needs no user configuration. */
const IDENTITY = {
  GIT_AUTHOR_NAME: 'dsh-rewind',
  GIT_AUTHOR_EMAIL: 'rewind@dsh.local',
  GIT_COMMITTER_NAME: 'dsh-rewind',
  GIT_COMMITTER_EMAIL: 'rewind@dsh.local',
}

/**
 * Parse `diff-index --name-status -z`, whose records are `status\0path\0`.
 * Rename detection is off, so a rename arrives as an add plus a delete.
 * @param {string} text - NUL-separated command output.
 * @returns {Array<{ status: string, path: string }>}
 */
function parseNameStatusZ(text) {
  const parts = text.split('\0')
  const files = []
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const status = parts[index]
    const path = parts[index + 1]
    if (status === undefined || status === '' || path === undefined || path === '') break
    files.push({ status: status.charAt(0), path })
  }
  return files
}

/**
 * Observe top-level turns, keep their checkpoints, and serve the restart API.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 */
export function apply(ctx) {
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())

  /** @type {string | null | undefined} */
  let gitExecutable
  const resolveGit = () => {
    if (gitExecutable === undefined) {
      gitExecutable = ctx.subprocess.resolveExecutable('git', undefined, lifetime.signal)
        .catch(() => null)
    }
    return gitExecutable
  }

  /**
   * Run one git command to completion.
   * @param {readonly string[]} args - git arguments.
   * @param {{ cwd: string, env?: Record<string, string>, signal?: AbortSignal, maxBytes?: number }} options
   * @returns {Promise<{ exitCode: number | null, stdout: string, stderr: string }>}
   */
  async function run(args, options) {
    const executable = await resolveGit()
    if (executable === null) throw new Error('git is unavailable')
    const signal = AbortSignal.any([
      options.signal ?? lifetime.signal,
      AbortSignal.timeout(GIT_TIMEOUT_MS),
    ])
    const handle = ctx.subprocess.spawn({
      argv: [executable, ...args],
      cwd: options.cwd,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: options.maxBytes ?? 8 * 1024 * 1024 },
        stderr: { maxBytes: 64 * 1024 },
      },
      graceMs: 2_000,
      signal,
      env: {
        GIT_CONFIG_COUNT: '0',
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        LC_ALL: 'C',
        ...options.env,
      },
    })
    const outcome = await handle.done
    const stdout = handle.collected.stdout?.readFrom(0).text ?? ''
    const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
    return { exitCode: outcome.exitCode, stdout, stderr }
  }

  /**
   * Reject a command that did not exit zero.
   * @param {{ exitCode: number | null, stderr: string }} result
   * @param {string} what - label for the failure.
   */
  function ok(result, what) {
    if (result.exitCode !== 0) throw new Error(`${what} failed: ${result.stderr.trim()}`)
    return result
  }

  /** @type {Map<string, Map<number, Promise<{ commit: string, root: string, seq: number } | null>>>} */
  const checkpoints = new Map()

  /**
   * Snapshot the working tree of the repository enclosing a directory.
   * @param {string} sessionId - owning session.
   * @param {number} turn - turn number the snapshot belongs to.
   * @param {string} cwd - session working directory.
   * @param {number} seq - seq of the `turn/start` event.
   */
  async function snapshot(sessionId, turn, cwd, seq) {
    const root = ok(await run(['rev-parse', '--show-toplevel'], { cwd }), 'rev-parse').stdout.trim()
    if (root === '') throw new Error('not a git repository')
    const scratch = await mkdtemp(join(tmpdir(), 'dsh-rewind-'))
    try {
      const env = { GIT_INDEX_FILE: join(scratch, 'index') }
      ok(await run(['add', '--all', '--ignore-errors'], { cwd: root, env }), 'git add')
      const tree = ok(await run(['write-tree'], { cwd: root, env }), 'write-tree').stdout.trim()
      const commit = ok(await run(['commit-tree', tree, '-m', `dsh-rewind checkpoint turn ${turn}`], {
        cwd: root, env: { ...env, ...IDENTITY },
      }), 'commit-tree').stdout.trim()
      ok(await run(['update-ref', `${REF_PREFIX}/${sessionId}/${turn}`, commit], { cwd: root }), 'update-ref')
      return { commit, root, seq }
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(() => {})
    }
  }

  /**
   * Compare the working tree with the checkpoint of one turn.
   * @param {string} sessionId - owning session.
   * @param {number} turn - checkpointed turn.
   * @param {AbortSignal} [signal] - caller cancellation.
   */
  async function compare(sessionId, turn, signal) {
    const entry = checkpoints.get(sessionId)?.get(turn)
    if (entry === undefined) return { available: false, reason: 'no-checkpoint', files: [] }
    const checkpoint = await entry
    if (checkpoint === null) return { available: false, reason: 'checkpoint-failed', files: [] }
    const scratch = await mkdtemp(join(tmpdir(), 'dsh-rewind-'))
    try {
      const env = { GIT_INDEX_FILE: join(scratch, 'index') }
      ok(await run(['read-tree', checkpoint.commit], { cwd: checkpoint.root, env, signal }), 'read-tree')
      ok(await run(['add', '--all', '--ignore-errors'], { cwd: checkpoint.root, env, signal }), 'git add')
      const out = ok(await run(['diff-index', '--name-status', '-z', checkpoint.commit], {
        cwd: checkpoint.root, env, signal,
      }), 'diff-index')
      return { available: true, root: checkpoint.root, commit: checkpoint.commit, files: parseNameStatusZ(out.stdout) }
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(() => {})
    }
  }

  /**
   * Restore the paths that differ from a checkpoint.
   * @param {{ root: string, commit: string, files: Array<{ status: string, path: string }> }} result
   * @param {AbortSignal} [signal] - caller cancellation.
   * @returns {Promise<string[]>} the restored paths.
   */
  async function restore(result, signal) {
    const restored = []
    for (const file of result.files.slice(0, MAX_FILES)) {
      if (file.status === 'A') {
        await rm(resolve(result.root, file.path), { force: true }).catch(() => {})
      } else {
        ok(await run(['restore', '--source', result.commit, '--worktree', '--', file.path], {
          cwd: result.root, signal,
        }), 'git restore')
      }
      restored.push(file.path)
    }
    return restored
  }

  /** Read a bounded JSON body. */
  async function readJson(req) {
    const chunks = []
    let total = 0
    for await (const chunk of req) {
      total += chunk.length
      if (total > BODY_LIMIT) throw new Error('request body too large')
      chunks.push(chunk)
    }
    const text = Buffer.concat(chunks).toString('utf8')
    return text === '' ? {} : JSON.parse(text)
  }

  /** The seq of one turn's `turn/start` event. */
  function turnStartSeq(session, turn) {
    const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : session.events
    for (const event of events ?? []) {
      if (event.type === 'turn/start' && event.data?.turn === turn) return event.seq
    }
    return undefined
  }

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/start') return
    const { cwd, origin, delegationDepth } = session.header
    if (cwd === undefined || origin === 'subagent' || (delegationDepth ?? 0) > 0) return
    const turn = event.data.turn
    const entry = snapshot(session.id, turn, cwd, event.seq).catch((error) => {
      ctx.logger?.warn(`dsh-rewind: checkpoint for turn ${turn} failed: ${error.message}`)
      return null
    })
    let byTurn = checkpoints.get(session.id)
    if (byTurn === undefined) {
      byTurn = new Map()
      checkpoints.set(session.id, byTurn)
    }
    byTurn.set(turn, entry)
  })
  ctx.on('session/disposed', (session) => { checkpoints.delete(session.id) })

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/dsh-rewind/api',
    handler: async (req, res) => {
      const write = (status, payload) => {
        res.statusCode = status
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify(payload))
      }
      try {
        if (ctx.connection.requestRejection(req) !== undefined) return write(403, { ok: false, error: 'forbidden' })
        if (req.method !== 'POST') return write(405, { ok: false, error: 'method not allowed' })
        const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
        const method = pathname.startsWith('/dsh-rewind/api/')
          ? pathname.slice('/dsh-rewind/api/'.length)
          : ''
        const body = await readJson(req)
        const sessionId = String(body.sessionId ?? '')
        const turn = Number(body.turn)

        if (method === 'preview') {
          if (sessionId === '' || !Number.isSafeInteger(turn)) return write(400, { ok: false, error: 'sessionId and turn are required' })
          const compared = await compare(sessionId, turn)
          return write(200, { ok: true, ...compared })
        }

        if (method === 'restart') {
          if (sessionId === '' || !Number.isSafeInteger(turn)) return write(400, { ok: false, error: 'sessionId and turn are required' })
          const session = ctx.sessions.get(sessionId)
          if (session === undefined) return write(409, { ok: false, error: 'that conversation is no longer open', code: 'not-live' })

          const entry = checkpoints.get(sessionId)?.get(turn)
          const checkpoint = entry === undefined ? null : await entry
          const seq = checkpoint?.seq ?? turnStartSeq(session, turn)
          if (seq === undefined) return write(409, { ok: false, error: 'no turn boundary for that message', code: 'no-boundary' })
          if (seq <= 0) return write(409, { ok: false, error: 'the first message cannot be restarted', code: 'first-turn' })

          let reverted = []
          if (body.revert === true && checkpoint !== null) {
            const compared = await compare(sessionId, turn)
            if (compared.available) reverted = await restore(compared)
          }

          const child = ctx.sessions.fork(session, seq - 1)
          return write(200, {
            ok: true,
            childId: child.id,
            reverted,
            checkpoint: checkpoint !== null,
          })
        }

        return write(404, { ok: false, error: 'unknown method' })
      } catch (error) {
        return write(500, { ok: false, error: String(error?.message ?? error) })
      }
    },
  }), 'dsh-rewind: /dsh-rewind/api routes')
}
