import { lstat, readFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

export type EngineName = "tartaros" | "srt"

/** What the user writes in the config file. Every field is optional. */
export interface UserConfig {
  /** Which sandbox runs the commands. */
  engine?: EngineName
  /** "enforce" blocks a command the sandbox cannot run; "permissive" runs it unconfined with a warning. */
  mode?: "enforce" | "permissive"
  /** Absolute path to the engine's executable. Default: found on PATH. */
  bin?: string
  /** Extra writable directories besides the project and the session's temp directory. */
  write?: string[]
  /** Paths the commands cannot read. Replaces the default list when set. */
  denyRead?: string[]
  /** Paths added to the default deny-read list. */
  extraDenyRead?: string[]
  /** Paths inside a writable directory the commands cannot write. Added to the protected names. */
  denyWrite?: string[]
  /** Domains the commands may reach. Empty with network "none" means no network. */
  allowDomains?: string[]
  /** "none" (default): only allowDomains. "all": unrestricted network. */
  network?: "none" | "all"
  /** Extra arguments passed to the engine as is, before the command. */
  engineArgs?: string[]
}

export interface Config {
  engine: EngineName
  mode: "enforce" | "permissive"
  bin?: string
  write: string[]
  denyRead: string[]
  denyWrite: string[]
  allowDomains: string[]
  network: "none" | "all"
  engineArgs: string[]
  /** Where the config was read from, or undefined when the defaults apply. */
  source?: string
}

/** Credential stores and OpenCode's own data. The commands never need these. */
export const DEFAULT_DENY_READ = [
  "~/.ssh",
  "~/.aws",
  "~/.gnupg",
  "~/.kube",
  "~/.docker/config.json",
  "~/.netrc",
  "~/.npmrc",
  "~/.pypirc",
  "~/.config/gh",
  "~/.config/gcloud",
  "~/.azure",
  "~/.local/share/opencode",
  "~/.config/opencode",
]

/**
 * Names that OpenCode or another agent loads and runs from a project: config, plugins, skills, agents and git hooks.
 * A sandboxed command must not plant them for the unconfined host to load later. Relative to each writable root.
 */
export const PROTECTED_NAMES = [
  ".opencode",
  ".claude",
  ".agents",
  ".codex",
  "opencode.json",
  "opencode.jsonc",
  ".git/hooks",
  ".git/config",
]

export function configDirectory(env: NodeJS.ProcessEnv = process.env) {
  const base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(os.homedir(), ".config")
  return path.join(base, "opencode-any-sandbox")
}

export function expandHome(value: string, home = os.homedir()) {
  if (value === "~") return home
  if (value.startsWith("~/")) return path.join(home, value.slice(2))
  return value
}

const stringList = (value: unknown, field: string): string[] | undefined => {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    throw new Error(`opencode-any-sandbox: "${field}" must be a list of strings`)
  return value
}

/** Parses and validates a config object. Unknown keys are an error, so a typo does not silently weaken the sandbox. */
export function parse(raw: unknown, source?: string): Config {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("opencode-any-sandbox: config must be a JSON object")
  const input = raw as Record<string, unknown>
  // null is not "use the default": a key that is present must hold a valid value.
  for (const [key, value] of Object.entries(input)) if (value === null) throw new Error(`opencode-any-sandbox: "${key}" cannot be null; remove the key to use its default`)
  const known = new Set(["$schema", "engine", "mode", "bin", "write", "denyRead", "extraDenyRead", "denyWrite", "allowDomains", "network", "engineArgs"])
  for (const key of Object.keys(input)) if (!known.has(key)) throw new Error(`opencode-any-sandbox: unknown config key "${key}"`)
  const engine = input.engine ?? "tartaros"
  if (engine !== "tartaros" && engine !== "srt") throw new Error(`opencode-any-sandbox: engine must be "tartaros" or "srt"`)
  const mode = input.mode ?? "enforce"
  if (mode !== "enforce" && mode !== "permissive") throw new Error(`opencode-any-sandbox: mode must be "enforce" or "permissive"`)
  const network = input.network ?? "none"
  if (network !== "none" && network !== "all") throw new Error(`opencode-any-sandbox: network must be "none" or "all"`)
  if (input.bin !== undefined && (typeof input.bin !== "string" || !path.isAbsolute(expandHome(input.bin))))
    throw new Error(`opencode-any-sandbox: "bin" must be an absolute path`)
  const absolute = (list: string[], field: string) =>
    list.map((item) => {
      const value = expandHome(item)
      if (!path.isAbsolute(value)) throw new Error(`opencode-any-sandbox: "${field}" entries must be absolute or start with ~/: ${item}`)
      return path.normalize(value)
    })
  return {
    engine,
    mode,
    bin: input.bin === undefined ? undefined : expandHome(input.bin as string),
    write: absolute(stringList(input.write, "write") ?? [], "write"),
    denyRead: absolute([...(stringList(input.denyRead, "denyRead") ?? DEFAULT_DENY_READ), ...(stringList(input.extraDenyRead, "extraDenyRead") ?? [])], "denyRead"),
    denyWrite: absolute(stringList(input.denyWrite, "denyWrite") ?? [], "denyWrite"),
    allowDomains: stringList(input.allowDomains, "allowDomains") ?? [],
    network,
    engineArgs: stringList(input.engineArgs, "engineArgs") ?? [],
    source,
  }
}

/**
 * Reads the config only from the user's config directory. Project files and plugin options are ignored on purpose:
 * a repository must not be able to turn the sandbox off or widen it.
 */
export async function load(env: NodeJS.ProcessEnv = process.env): Promise<Config> {
  const file = path.join(configDirectory(env), "config.json")
  let text: string
  try {
    text = await readFile(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      // A symlink whose target is gone is not "no config": the user meant one, so do not fall back to the defaults.
      const link = await lstat(file).catch(() => undefined)
      if (!link) return parse({})
      throw new Error(`${file} points to a file that does not exist`)
    }
    throw new Error(`cannot read ${file}: ${(error as Error).message}`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new Error(`${file} is not valid JSON (comments are not allowed): ${(error as Error).message}`)
  }
  try {
    return parse(raw, file)
  } catch (error) {
    throw new Error(`${file}: ${(error as Error).message.replace(/^opencode-any-sandbox: /, "")}`)
  }
}
