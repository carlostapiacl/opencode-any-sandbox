import { execFile } from "node:child_process"
import { access, constants, realpath, writeFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { PROTECTED_NAMES, configDirectory, type Config, type EngineName } from "./config.js"

const run = promisify(execFile)

/** What the sandbox must enforce for one OpenCode location. Paths are absolute and canonical. */
export interface Policy {
  project: string
  /** The session's private temp directory: writable, exported as TMPDIR. */
  scratch: string
  writable: string[]
  denyWrite: string[]
  denyRead: string[]
  allowDomains: string[]
  network: "none" | "all"
}

export interface Engine {
  name: EngineName
  /** Canonical path of the engine's executable. */
  executable: string
  /** argv placed before the shell and its arguments. */
  prefix: string[]
  /** Variables the launcher exports for the engine process itself (not a way to pass secrets to the command). */
  env: Record<string, string>
}

const contains = (root: string, target: string) => {
  const relative = path.relative(root, target)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

async function canonical(value: string) {
  try {
    return await realpath(value)
  } catch {
    return path.resolve(value)
  }
}

export async function policy(config: Config, project: string, scratch: string): Promise<Policy> {
  const root = await canonical(project)
  if (root === path.parse(root).root) throw new Error("the filesystem root cannot be the sandbox's project")
  const temp = await canonical(scratch)
  const writable = [...new Set([root, temp, ...(await Promise.all(config.write.map(canonical)))])]
  // The temp directory holds throwaway work (a scratch git repo, a build), so its names are not protected.
  const protectedPaths = writable
    .filter((item) => item !== temp)
    .flatMap((item) => PROTECTED_NAMES.map((name) => path.join(item, name)))
  return {
    project: root,
    scratch: temp,
    writable,
    denyWrite: [...new Set([...protectedPaths, ...config.denyWrite])],
    denyRead: [...new Set(config.denyRead)],
    allowDomains: config.allowDomains,
    network: config.network,
  }
}

async function which(name: string, env: NodeJS.ProcessEnv) {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, name)
    try {
      await access(candidate, constants.X_OK)
      return candidate
    } catch {}
  }
  return undefined
}

export async function resolveExecutable(config: Config, env: NodeJS.ProcessEnv = process.env) {
  const found = config.bin ?? (await which(config.engine, env))
  if (!found) throw new Error(`${config.engine} was not found on PATH; install it or set "bin" in the config`)
  await access(found, constants.X_OK)
  return realpath(found)
}

/**
 * Builds the engine's argv for a policy. Every protection is written as an explicit rule, so it does not depend on
 * what the engine happens to protect by default.
 */
export async function build(config: Config, executable: string, policy: Policy, privateDir: string): Promise<Engine> {
  // The engine, the launcher and the config live outside the sandbox. A writable root that holds any of them would
  // let one confined command rewrite the sandbox for every later one.
  for (const item of [executable, privateDir, await canonical(configDirectory())]) {
    const holder = policy.writable.find((root) => contains(root, item))
    if (holder) throw new Error(`writable directory ${holder} contains ${item}, which must stay out of the sandbox's reach`)
  }
  if (config.engine === "tartaros") {
    const prefix = [executable, "run"]
    for (const item of policy.writable) prefix.push("--write", item)
    for (const item of policy.denyWrite) prefix.push("--write-deny", item)
    for (const item of policy.denyRead) prefix.push("--read-deny", item)
    for (const item of policy.allowDomains) prefix.push("--allow-domain", item)
    if (policy.network === "all") prefix.push("--net")
    prefix.push("--env", "OPENCODE_SESSION_ID", "--env", "TMPDIR=" + policy.scratch, ...config.engineArgs, "--")
    return { name: "tartaros", executable, prefix, env: {} }
  }
  if (policy.network === "all")
    throw new Error('srt has no "allow all network" setting; list the domains in "allowDomains" instead')
  const settings = path.join(privateDir, "srt-settings.json")
  await writeFile(
    settings,
    JSON.stringify(
      {
        filesystem: { denyRead: policy.denyRead, allowWrite: policy.writable, denyWrite: policy.denyWrite },
        network: { allowedDomains: policy.allowDomains, deniedDomains: [] },
      },
      null,
      2,
    ),
    { mode: 0o600 },
  )
  // srt hands the command TMPDIR=$CLAUDE_CODE_TMPDIR (default /tmp/claude, which may not exist): use the scratch dir.
  return {
    name: "srt",
    executable,
    prefix: [executable, "--settings", settings, ...config.engineArgs, "--"],
    env: { CLAUDE_CODE_TMPDIR: policy.scratch },
  }
}

/** Runs `exit 0` through the engine. A sandbox that cannot start a trivial command will not start the agent's. */
export async function probe(engine: Engine, cwd: string) {
  const [file, ...args] = engine.prefix
  // SIGKILL: an engine that ignores SIGTERM must not leave the plugin waiting forever.
  let timer: NodeJS.Timeout | undefined
  // A child the engine leaves behind can hold the pipes open after the kill: stop waiting anyway.
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${engine.name} did not finish "exit 0" within 20 s`)), 20_000)
  })
  try {
    await Promise.race([
      run(file, [...args, "/bin/sh", "-c", "exit 0"], {
        cwd,
        timeout: 15_000,
        killSignal: "SIGKILL",
        env: { ...process.env, ...engine.env },
      }),
      deadline,
    ])
  } finally {
    clearTimeout(timer)
  }
}

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

/** The launcher OpenCode runs as the shell. It runs outside the sandbox and starts the real shell inside it. */
export function launcher(engine: Engine) {
  return [
    "#!/bin/sh",
    "# opencode-any-sandbox: runs the real shell inside the configured sandbox.",
    'real=$OPENCODE_ANY_SANDBOX_SHELL',
    "unset OPENCODE_ANY_SANDBOX_SHELL",
    'if [ -z "$real" ]; then echo "opencode-any-sandbox: no shell to run" >&2; exit 126; fi',
    ...Object.entries(engine.env).map(([key, value]) => `export ${key}=${quote(value)}`),
    `exec ${engine.prefix.map(quote).join(" ")} "$real" "$@"`,
    "",
  ].join("\n")
}
