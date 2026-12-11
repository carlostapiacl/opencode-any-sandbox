import { AsyncLocalStorage } from "node:async_hooks"
import { access, lstat, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { PROTECTED_NAMES, configDirectory, load, type Config } from "./config.js"
import { STATUS, type Blocked, type Status } from "./rpc.js"
import { build, checkPatterns, costs, launcher, policy as buildPolicy, probe, resolveExecutable, type Engine, type Policy } from "./engines.js"

export { STATUS } from "./rpc.js"
export type { Status, Blocked } from "./rpc.js"
export { DEFAULT_DENY_READ, PROTECTED_NAMES, parse as parseConfig } from "./config.js"
export type { Config, UserConfig } from "./config.js"

const ID = "opencode-any-sandbox"
const SHELL_ENV = "OPENCODE_ANY_SANDBOX_SHELL"

// The slice of the OpenCode V2 plugin context this plugin uses (see @opencode/plugin).
interface ShellCreateBefore {
  command: string
  cwd: string
  timeout: number
  shell: string
  env: Record<string, string | undefined>
}
interface PermissionEvaluation {
  readonly sessionID?: string
  readonly action: string
  readonly resources: ReadonlyArray<string>
  effect: string
  message?: string
}
type ToolExecute = (input: unknown, context: { id: string } & Record<string, unknown>) => Promise<unknown>
interface ToolValue {
  description?: string
  execute: ToolExecute
}
export interface Context {
  /** `project.directory` is the root of the checkout that holds `directory` (`/` or the directory itself without one). */
  readonly location: { readonly directory: string; readonly project?: { readonly directory?: string } }
  readonly shell: { hook(name: "create.before", cb: (event: ShellCreateBefore) => Promise<void> | void): Promise<unknown> }
  readonly permission: { hook(name: "evaluate", cb: (event: PermissionEvaluation) => Promise<void> | void): Promise<unknown> }
  readonly tool: {
    transform(cb: (editor: { update(name: string, fn: (tool: ToolValue) => void): void }) => void): Promise<unknown>
    reload?(): Promise<void>
  }
  /** Absent in hosts without RPC: the TUI part then has nothing to show, and the sandbox works the same. */
  readonly rpc?: {
    register(
      definition: typeof STATUS,
      handlers: { status: () => Promise<Status> },
    ): Promise<{ events: { emit(name: "blocked", data: Blocked): Promise<void> } }>
  }
}

type State =
  | { ok: true; config: Config; policy: Policy; engine: Engine; privateDir: string; costs: string[] }
  | { ok: false; mode: "enforce" | "permissive"; engine: string; reason: string; denyWrite: string[] }

const log = (message: string) => console.warn(`[${ID}] ${message}`)

// The `opencode.session.move` tool, under the name OpenCode registers it with (namespace dots become underscores).
const MOVE_TOOL = "opencode_session_move"

// Each session's working directory as moved by the `cd` tool, by session ID. Shared by every Location's instance of
// the plugin: OpenCode keeps a session's cwd when `opencode.session.move` takes it to another Location.
const cwds = new Map<string, string>()

// macOS and Windows volumes ignore case by default: `.OPENCODE` is `.opencode` there.
const fold = process.platform === "darwin" || process.platform === "win32" ? (value: string) => value.toLowerCase() : (value: string) => value

const contains = (root: string, target: string) => {
  const relative = path.relative(fold(root), fold(target))
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

/** The real path of a file that may not exist yet: its deepest existing ancestor resolved, the rest appended. */
async function realTarget(value: string) {
  let current = value
  const rest: string[] = []
  for (;;) {
    try {
      return path.join(await realpath(current), ...rest)
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return value
      rest.unshift(path.basename(current))
      current = parent
    }
  }
}

const expandHome = (value: string) =>
  value === "~" ? os.homedir() : value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value

const isRelative = (resource: string) => !/^[A-Za-z0-9_-]+:(?=\/)/.test(resource) && !path.isAbsolute(resource)

/** OpenCode names a file as `<environment>:<absolute path>`, a glob like `/dir/*`, or a path relative to the project. */
export function resourcePath(resource: string, project: string) {
  let value = resource.replace(/^[A-Za-z0-9_-]+:(?=\/)/, "")
  value = value.replace(/\/\*+$/, "").replace(/\*+$/, "")
  if (!value) return undefined
  return path.resolve(project, value)
}

/** The project's root, the session's directory inside it, and that directory when it is itself a protected place. */
interface Anchor {
  root: string
  here: string
  inside?: string
}

/**
 * The sandbox is anchored at the project's root, not at the session's directory: `opencode.session.move` can put a
 * session in any directory of the project, `.opencode/agents` included, and the plugin then runs for that directory.
 */
async function anchor(location: Context["location"]): Promise<Anchor> {
  const here = await realTarget(path.resolve(location.directory))
  let root = here
  const given = location.project?.directory
  if (typeof given === "string" && path.isAbsolute(given)) {
    const candidate = await realTarget(path.resolve(given))
    // OpenCode answers `/` for a session with no project; a root that does not hold the directory is not its root.
    if (candidate !== path.parse(candidate).root && contains(candidate, here)) root = candidate
  }
  if (root !== here) return { root, here, inside: touchesProtectedName(path.relative(fold(root), fold(here))) ? here : undefined }
  // No project above the directory: OpenCode makes a directory without git its own project, so a session moved into
  // `.opencode/agents` of such a project is its own root there. Judge the whole path, unless it is a repository's root.
  for (const marker of [".git", ".hg"])
    try {
      await lstat(path.join(here, marker))
      return { root, here }
    } catch {}
  return { root, here, inside: touchesProtectedName(here) ? here : undefined }
}

async function prepare({ root, here, inside }: Anchor): Promise<State> {
  let config: Config
  try {
    config = await load()
  } catch (error) {
    // A config that cannot be read cannot say "permissive": fail closed.
    return { ok: false, mode: "enforce", engine: "none", reason: `invalid config: ${(error as Error).message}`, denyWrite: [] }
  }
  // README promise: on Windows commands are blocked, whatever the mode.
  if (process.platform === "win32") return { ok: false, mode: "enforce", engine: config.engine, reason: "Windows is not supported yet", denyWrite: config.denyWrite }
  // Its own config would be writable from there, whatever the engine: blocked in every mode.
  if (inside)
    return {
      ok: false,
      mode: "enforce",
      engine: config.engine,
      reason: `the session's directory ${inside} is inside a protected place (OpenCode config, skills, agents or git hooks); move the session back to the project`,
      denyWrite: config.denyWrite,
    }
  const made: string[] = []
  let stage = "creating its temp directories"
  try {
    // Canonical (/private/var/... on macOS), so the check that keeps them out of every writable root compares like with like.
    const privateDir = await realpath(await mkdtemp(path.join(os.tmpdir(), `${ID}-`)))
    made.push(privateDir)
    const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), `${ID}-tmp-`)))
    made.push(scratch)
    stage = "finding the engine"
    const executable = await resolveExecutable(config)
    if (config.engine === "tartaros") {
      stage = "checking its version"
      await checkPatterns(executable, privateDir)
    }
    stage = "building the policy"
    const policy = await buildPolicy(config, root, scratch, here)
    const engine = await build(config, executable, policy, privateDir)
    stage = "checking that it holds the protected paths"
    const open = await probe(engine, policy.project, policy.denyWrite)
    if (open.length) {
      const shown = open.slice(0, 3).join(", ") + (open.length > 3 ? ` and ${open.length - 3} more` : "")
      throw new Error(`a command inside it could write ${shown}`)
    }
    return { ok: true, config, policy, engine, privateDir, costs: await costs(engine) }
  } catch (error) {
    await removeAll(made)
    const detail = (error as { stderr?: string }).stderr?.trim() || (error as Error).message
    return {
      ok: false,
      mode: config.mode,
      engine: config.engine,
      reason: `${config.engine} failed while ${stage}: ${detail}`,
      denyWrite: config.denyWrite,
    }
  }
}

/** Removes each directory on its own, so one failure does not leave the others behind. */
async function removeAll(dirs: string[]) {
  await Promise.allSettled(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
}

/** Normalized path segments of a resource relative to some directory OpenCode chose (the session's cwd). */
function touchesProtectedName(relative: string) {
  // A backslash is a separator only on Windows; elsewhere it is part of a file name.
  const separators = process.platform === "win32" ? /[\\/]+/ : /\/+/
  const segments = path.normalize(relative).split(separators).filter((item) => item && item !== "." && item !== "..").map(fold)
  return PROTECTED_NAMES.some((name) => {
    const parts = name.split("/").map(fold)
    for (let i = 0; i + parts.length <= segments.length; i++)
      if (parts.every((part, j) => segments[i + j] === part)) return true
    return false
  })
}

function describe(state: State & { ok: true }) {
  const { policy, engine } = state
  const network =
    policy.network === "all" ? "Network is open." : policy.allowDomains.length ? `Network is limited to: ${policy.allowDomains.join(", ")}.` : "There is no network access."
  return (
    ` Shell commands run inside the ${engine.name} sandbox. Writes are limited to the project, $TMPDIR` +
    (policy.writable.length > 2 ? " and configured directories" : "") +
    `; OpenCode config, skills, agents and git hooks in the project are read-only. ${network}` +
    " Credential stores such as ~/.ssh and ~/.aws are unreadable." +
    // What holding those paths costs on this host (tartaros, Linux without a mount namespace): a model that knows it
    // creates the file elsewhere instead of retrying.
    (state.costs.length ? ` On this host, ${state.costs.join("; ")}.` : "")
  )
}

export const plugin = {
  id: ID,
  async setup(ctx: Context) {
    const announce = (current: State) => {
      if (current.ok) log(`shell commands run inside ${current.engine.name} (${current.engine.executable})${current.costs.map((cost) => `; ${cost}`).join("")}`)
      else log(current.mode === "enforce" ? `${current.reason}; shell commands are blocked` : `${current.reason}; shell commands run unconfined`)
    }
    const where = await anchor(ctx.location)
    const { root, here } = where
    let state = await prepare(where)
    announce(state)
    // A failed start is tried again, at most every 30 s, when a command or the TUI needs the sandbox: installing the
    // engine or fixing the config then works without restarting OpenCode.
    const current = () => state
    let lastTry = Date.now()
    let retrying: Promise<void> | undefined
    const recover = async () => {
      if (state.ok || process.platform === "win32" || Date.now() - lastTry < 30_000) return
      retrying ??= (async () => {
        lastTry = Date.now()
        const next = await prepare(where)
        if (next.ok || next.reason !== (state.ok ? "" : state.reason)) announce(next)
        state = next
        // The shell tool's description tells the model whether it is sandboxed: rebuild it.
        if (next.ok) await ctx.tool.reload?.().catch(() => {})
      })().finally(() => (retrying = undefined))
      await retrying
    }

    let blockedCount = 0
    const status = (): Status => {
      const state = current()
      if (!state.ok) return { state: state.mode === "enforce" ? "blocked" : "off", engine: state.engine, reason: state.reason, blocked: blockedCount }
      const { policy, engine } = state
      return {
        state: "on",
        engine: engine.name,
        network: policy.network === "all" ? "open" : policy.allowDomains.length ? policy.allowDomains.join(", ") : "none",
        project: policy.project,
        scratch: policy.scratch,
        writable: policy.writable,
        protected: policy.denyWrite,
        denyRead: policy.denyRead,
        costs: state.costs,
        blocked: blockedCount,
      }
    }
    const rpc = await ctx.rpc?.register(STATUS, {
      status: async () => {
        await recover()
        return status()
      },
    }).catch((error: Error) => {
      log(`the status for the TUI is not available: ${error.message}`)
      return undefined
    })
    const report = (event: Blocked) => {
      blockedCount++
      void rpc?.events.emit("blocked", event).catch(() => {})
    }

    const calls = new AsyncLocalStorage<{ sessionID?: string }>()
    // The commands of the agent's shell calls in progress, to recognize one whose async context got lost on the way.
    const running = new Map<symbol, string>()
    const launchers = new Map<string, Promise<string>>()
    const writeLauncher = async (name: string) => {
      const state = current()
      if (!state.ok) throw new Error("no sandbox")
      const file = path.join(state.privateDir, name)
      const partial = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}`
      try {
        await writeFile(partial, launcher(state.engine), { mode: 0o700, flag: "wx" })
        await rename(partial, file)
      } catch (error) {
        await rm(partial, { force: true })
        throw error
      }
      return file
    }
    // One launcher per shell name: concurrent first calls share one write, a failed write is retried by the next call,
    // and a launcher that something removed is written again, once.
    const launcherFor = async (name: string) => {
      for (let attempt = 0; ; attempt++) {
        let pending = launchers.get(name)
        if (!pending) {
          const created = writeLauncher(name)
          pending = created
          launchers.set(name, created)
          created.catch(() => launchers.get(name) === created && launchers.delete(name))
        }
        const file = await pending
        try {
          await access(file)
          return file
        } catch (error) {
          if (launchers.get(name) === pending) launchers.delete(name)
          if (attempt > 0) throw error
        }
      }
    }

    await ctx.tool.transform((editor) => {
      editor.update("shell", (tool) => {
        const state = current()
        if (state.ok) tool.description = (tool.description ?? "") + describe(state)
        else if (state.mode === "permissive")
          tool.description = (tool.description ?? "") + ` Shell commands run WITHOUT a sandbox (${ID}: ${state.reason}).`
        else tool.description = (tool.description ?? "") + ` Shell commands are blocked (${ID}: ${state.reason}).`
        const execute = tool.execute
        tool.execute = async (input, context) => {
          const key = Symbol()
          const command = (input as { command?: unknown } | undefined)?.command
          if (typeof command === "string") running.set(key, command)
          try {
            const sessionID = typeof context.sessionID === "string" ? context.sessionID : undefined
            return await calls.run({ sessionID }, () => execute(input, context))
          } finally {
            running.delete(key)
          }
        }
      })
    })

    await ctx.shell.hook("create.before", async (event) => {
      // Only the agent's shell tool is confined: the server's own commands and the user's terminals are not.
      const call = calls.getStore()
      // Outside the tool's async context, a shell is the agent's only if it runs a command the agent is running now. A
      // user's `!` command or the server's own shells are left alone; the agent's command is never let through.
      if (!call && ![...running.values()].includes(event.command)) return
      const sessionID = call?.sessionID
      await recover()
      const state = current()
      if (!state.ok) {
        if (state.mode === "enforce") {
          const message = `${ID}: ${state.reason}. Command blocked.`
          report({ kind: "shell", message, sessionID })
          throw new Error(message)
        }
        return
      }
      // The sandbox protects the names above the session's directory, not in every directory: a command whose working
      // directory is a protected place, reached some way not seen here, is not run.
      if (await isGuarded(await realTarget(path.resolve(here, event.cwd || here)))) {
        const message = `${ID}: the working directory ${event.cwd} is protected while the shell is sandboxed. Command blocked.`
        report({ kind: "shell", message, sessionID })
        throw new Error(message)
      }
      const name = path.basename(event.shell)
      const file = await launcherFor(name)
      event.env[SHELL_ENV] = event.shell
      // TMPDIR is not changed here: the engine itself runs with this environment, and srt puts its sockets under
      // TMPDIR. tartaros hands the command the scratch directory with --env, srt through CLAUDE_CODE_TMPDIR.
      event.shell = file
    })

    // The file tools run inside OpenCode, outside the sandbox. Without this, one `write` to a protected path would undo
    // what the sandbox protects: plant a skill or a git hook, or rewrite this plugin's config.
    // Protected names are measured from the project's root; relative paths are resolved where OpenCode resolves them,
    // in the session's cwd, which is the session's directory until `cd` moves it.
    const project = root
    const guardedFor = new WeakMap<State, Promise<string[]>>()
    const guardedNow = () => {
      const state = current()
      let list = guardedFor.get(state)
      if (!list) {
        list = Promise.all(
          (state.ok
            ? [...state.policy.denyWrite, configDirectory(), state.privateDir, state.engine.executable]
            : [
                configDirectory(),
                ...state.denyWrite,
                ...PROTECTED_NAMES.map((name) => path.join(project, name)),
                ...(where.inside ? [where.inside] : []),
              ]
          ).map(realTarget),
        )
        guardedFor.set(state, list)
      }
      return list
    }
    // Both the path as written and where it really lands (a symlink inside the project can point at a protected place).
    // OpenCode also loads `.opencode` and `opencode.json` from subdirectories, so inside the project a protected name
    // counts at any depth, for the path as written and for where it really lands.
    const nestedName = (value: string) => contains(project, value) && touchesProtectedName(path.relative(fold(project), fold(value)))
    const isGuarded = async (value: string) => {
      const guarded = await guardedNow()
      if (guarded.some((root) => contains(root, value)) || nestedName(value)) return true
      const real = await realTarget(value)
      return guarded.some((root) => contains(root, real)) || nestedName(real)
    }

    // OpenCode resolves relative paths against the session's working directory, which the `cd` tool can move. Track it,
    // and refuse to move it into a protected place.
    await ctx.tool.transform((editor) => {
      try {
        editor.update("cd", (tool) => {
          const execute = tool.execute
          tool.execute = async (input, context) => {
            const sessionID = typeof context.sessionID === "string" ? context.sessionID : undefined
            const base = (sessionID && cwds.get(sessionID)) || here
            const raw = (input as { path?: unknown } | undefined)?.path
            const target = typeof raw === "string" && raw.trim() ? resourcePath(expandHome(raw.trim()), base) : undefined
            if (target && (await isGuarded(target))) {
              const message = `${ID}: ${raw} is protected while the shell is sandboxed; the working directory stays where it is.`
              report({ kind: "edit", message, sessionID })
              throw new Error(message)
            }
            const result = await execute(input, context)
            if (sessionID) {
              const cwd = (result as { output?: { cwd?: unknown } } | undefined)?.output?.cwd
              if (raw === null || cwd === null) cwds.delete(sessionID)
              else if (typeof cwd === "string") cwds.set(sessionID, resourcePath(cwd, base) ?? base)
              else if (target) cwds.set(sessionID, target)
            }
            return result
          }
        })
      } catch {
        // No `cd` tool in this OpenCode: the working directory is always the session's directory.
      }
    })

    // `opencode.session.move` changes the session's directory without asking when the destination is in the project.
    // OpenCode then runs this plugin for the destination, so a move into `.opencode/agents` would make it writable.
    await ctx.tool.transform((editor) => {
      try {
        editor.update(MOVE_TOOL, (tool) => {
          const execute = tool.execute
          tool.execute = async (input, context) => {
            const sessionID = typeof context.sessionID === "string" ? context.sessionID : undefined
            const raw = (input as { directory?: unknown } | undefined)?.directory
            const value = typeof raw === "string" ? expandHome(raw.trim()) : ""
            // OpenCode resolves the destination against the moved session's directory: this one, or another session's,
            // which is judged here by the names it touches.
            const target = value ? resourcePath(value, here) : undefined
            if (target && ((isRelative(value) && touchesProtectedName(value)) || (await isGuarded(target)))) {
              const message = `${ID}: ${raw} is protected while the shell is sandboxed; the session stays where it is.`
              report({ kind: "edit", message, sessionID })
              throw new Error(message)
            }
            return execute(input, context)
          }
        })
      } catch {
        // No move tool in this OpenCode.
      }
    })

    await ctx.permission.hook("evaluate", async (event) => {
      if (event.action !== "edit") return
      const base = (event.sessionID && cwds.get(event.sessionID)) || here
      let hit: string | undefined
      for (const item of event.resources) {
        const value = resourcePath(item, isRelative(item) ? base : project)
        if (value === undefined) continue
        // A relative resource is also judged by the names it touches, in case the cwd moved in a way not seen here.
        if ((isRelative(item) && touchesProtectedName(item)) || (await isGuarded(value))) {
          hit = item
          break
        }
      }
      if (!hit) return
      event.effect = "deny"
      event.message = `${ID}: ${hit} is protected while the shell is sandboxed (config, skills, agents, git hooks).`
      report({ kind: "edit", message: event.message, sessionID: event.sessionID })
    })

    return async () => {
      const state = current()
      if (!state.ok) return
      await removeAll([state.privateDir, state.policy.scratch])
    }
  },
}

export default plugin
