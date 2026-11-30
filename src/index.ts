import { AsyncLocalStorage } from "node:async_hooks"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { configDirectory, load, type Config } from "./config.js"
import { build, launcher, policy as buildPolicy, probe, resolveExecutable, type Engine, type Policy } from "./engines.js"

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
  readonly location: { readonly directory: string }
  readonly shell: { hook(name: "create.before", cb: (event: ShellCreateBefore) => Promise<void> | void): Promise<unknown> }
  readonly permission: { hook(name: "evaluate", cb: (event: PermissionEvaluation) => Promise<void> | void): Promise<unknown> }
  readonly tool: { transform(cb: (editor: { update(name: string, fn: (tool: ToolValue) => void): void }) => void): Promise<unknown> }
}

type State =
  | { ok: true; config: Config; policy: Policy; engine: Engine; privateDir: string }
  | { ok: false; mode: "enforce" | "permissive"; reason: string }

const log = (message: string) => console.warn(`[${ID}] ${message}`)

const contains = (root: string, target: string) => {
  const relative = path.relative(root, target)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

/** OpenCode names a file as `<environment>:<absolute path>`, a glob like `/dir/*`, or a path relative to the project. */
export function resourcePath(resource: string, project: string) {
  let value = resource.replace(/^[A-Za-z0-9_-]+:(?=\/)/, "")
  value = value.replace(/\/\*+$/, "").replace(/\*+$/, "")
  if (!value) return undefined
  return path.resolve(project, value)
}

async function prepare(directory: string): Promise<State> {
  let config: Config
  try {
    config = await load()
  } catch (error) {
    // A config that cannot be read cannot say "permissive": fail closed.
    return { ok: false, mode: "enforce", reason: `invalid config: ${(error as Error).message}` }
  }
  const privateDir = await mkdtemp(path.join(os.tmpdir(), `${ID}-`))
  const scratch = await mkdtemp(path.join(os.tmpdir(), `${ID}-tmp-`))
  try {
    const executable = await resolveExecutable(config)
    const policy = await buildPolicy(config, directory, scratch)
    const engine = await build(config, executable, policy, privateDir)
    await probe(engine, policy.project)
    return { ok: true, config, policy, engine, privateDir }
  } catch (error) {
    await rm(privateDir, { recursive: true, force: true })
    await rm(scratch, { recursive: true, force: true })
    const detail = (error as { stderr?: string }).stderr?.trim() || (error as Error).message
    return { ok: false, mode: config.mode, reason: `${config.engine} could not start a sandboxed command: ${detail}` }
  }
}

function describe(state: State & { ok: true }) {
  const { policy, engine } = state
  const network =
    policy.network === "all" ? "Network is open." : policy.allowDomains.length ? `Network is limited to: ${policy.allowDomains.join(", ")}.` : "There is no network access."
  return (
    ` Shell commands run inside the ${engine.name} sandbox. Writes are limited to the project, $TMPDIR` +
    (policy.writable.length > 2 ? " and configured directories" : "") +
    `; OpenCode config, skills, agents and git hooks in the project are read-only. ${network}` +
    " Credential stores such as ~/.ssh and ~/.aws are unreadable."
  )
}

export const plugin = {
  id: ID,
  async setup(ctx: Context) {
    const state = await prepare(ctx.location.directory)
    if (state.ok) log(`shell commands run inside ${state.engine.name} (${state.engine.executable})`)
    else log(state.mode === "enforce" ? `${state.reason}; shell commands are blocked` : `${state.reason}; shell commands run unconfined`)

    const calls = new AsyncLocalStorage<string>()
    let active = 0
    const launchers = new Map<string, string>()

    await ctx.tool.transform((editor) => {
      editor.update("shell", (tool) => {
        if (state.ok) tool.description = (tool.description ?? "") + describe(state)
        const execute = tool.execute
        tool.execute = async (input, context) => {
          active++
          try {
            return await calls.run(context.id, () => execute(input, context))
          } finally {
            active--
          }
        }
      })
    })

    await ctx.shell.hook("create.before", async (event) => {
      // Only the agent's shell tool is confined: the server's own commands and the user's terminals are not.
      if (calls.getStore() === undefined) {
        // A shell created while a tool call runs but outside its async context: treat it as the agent's.
        if (!active) return
      }
      if (!state.ok) {
        if (state.mode === "enforce") throw new Error(`${ID}: ${state.reason}. Command blocked.`)
        return
      }
      if (process.platform === "win32") throw new Error(`${ID}: Windows is not supported yet. Command blocked.`)
      const name = path.basename(event.shell)
      let file = launchers.get(name)
      if (!file) {
        // Named after the real shell, so OpenCode keeps passing the arguments that shell expects (zsh: +o nomatch -c).
        file = path.join(state.privateDir, name)
        await writeFile(file, launcher(state.engine), { mode: 0o700, flag: "w" })
        launchers.set(name, file)
      }
      event.env[SHELL_ENV] = event.shell
      // TMPDIR is not changed here: the engine itself runs with this environment, and srt puts its sockets under
      // TMPDIR. tartaros hands the command the scratch directory with --env; srt gives it its own (/tmp/claude).
      event.shell = file
    })

    // The file tools run inside OpenCode, outside the sandbox. Without this, one `write` to a protected path would undo
    // what the sandbox protects: plant a skill or a git hook, or rewrite this plugin's config.
    const guarded = state.ok
      ? [...state.policy.denyWrite, configDirectory(), state.privateDir, state.engine.executable]
      : [configDirectory()]
    await ctx.permission.hook("evaluate", (event) => {
      if (event.action !== "edit") return
      const project = state.ok ? state.policy.project : ctx.location.directory
      const hit = event.resources
        .map((item) => resourcePath(item, project))
        .find((item) => item !== undefined && guarded.some((root) => contains(root, item)))
      if (!hit) return
      event.effect = "deny"
      event.message = `${ID}: ${hit} is protected while the shell is sandboxed (config, skills, agents, git hooks).`
    })

    return async () => {
      if (!state.ok) return
      await rm(state.privateDir, { recursive: true, force: true })
      await rm(state.policy.scratch, { recursive: true, force: true })
    }
  },
}

export default plugin
