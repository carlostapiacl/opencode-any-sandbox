import { execFile, spawn } from "node:child_process"
import { access, constants, realpath, writeFile } from "node:fs/promises"
import path from "node:path"
import { PROTECTED_NAMES, configDirectory, type Config, type EngineName } from "./config.js"


/** What the sandbox must enforce for one OpenCode location. Paths are absolute and canonical. */
export interface Policy {
  project: string
  /** The session's private temp directory: writable, exported as TMPDIR. */
  scratch: string
  writable: string[]
  denyWrite: string[]
  // Glob patterns, `<root>/**/<name>` and `<root>/**/<name>/**` for each protected name and writable root: the same
  // names in every subdirectory, which fixed paths cannot cover. On macOS the first matches only the entry itself.
  denyWritePatterns: string[]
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

/**
 * `project` is the project's root, the writable directory. `location` is the session's directory, the project itself
 * or a directory inside it: OpenCode loads `.opencode`, `opencode.json` and the rest from there and from each directory
 * above it, up to the root, so those names are read-only at every one of those levels.
 */
export async function policy(config: Config, project: string, scratch: string, location: string = project): Promise<Policy> {
  const root = await canonical(project)
  if (root === path.parse(root).root) throw new Error("the filesystem root cannot be the sandbox's project")
  const temp = await canonical(scratch)
  const writable = [...new Set([root, temp, ...(await Promise.all(config.write.map(canonical)))])]
  // The session's directory and the directories between it and the root.
  const levels: string[] = []
  const here = await canonical(location)
  if (contains(root, here)) for (let dir = here; dir !== root; dir = path.dirname(dir)) levels.push(dir)
  // The temp directory holds throwaway work (a scratch git repo, a build), so its names are not protected.
  const protectedPaths = [...writable.filter((item) => item !== temp), ...levels].flatMap((item) =>
    PROTECTED_NAMES.map((name) => path.join(item, name)),
  )
  // A directory holding a glob character cannot be written as a pattern: it would match other paths and not this one.
  const roots = writable.filter((item) => item !== temp)
  const odd = roots.find((item) => /[*?[\]{}\\]/.test(item))
  if (odd) throw new Error(`the writable directory ${odd} holds a glob character (* ? [ ] { } \\), so its subdirectories cannot be protected`)
  const denyWritePatterns = roots.flatMap((item) => PROTECTED_NAMES.flatMap((name) => [`${item}/**/${name}`, `${item}/**/${name}/**`]))
  return {
    project: root,
    scratch: temp,
    writable,
    denyWrite: [...new Set([...protectedPaths, ...config.denyWrite])],
    denyWritePatterns,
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
  const configDir = await canonical(configDirectory())
  const configFile = await canonical(path.join(configDirectory(), "config.json"))
  for (const item of [executable, privateDir, configDir, configFile]) {
    const holder = policy.writable.find((root) => contains(root, item))
    if (holder) throw new Error(`writable directory ${holder} contains ${item}, which must stay out of the sandbox's reach`)
  }
  // Nor can a writable root sit inside the plugin's config directory.
  const nested = policy.writable.find((root) => contains(configDir, root))
  if (nested) throw new Error(`writable directory ${nested} is inside ${configDir}, which must stay out of the sandbox's reach`)
  if (config.engine === "tartaros") {
    const prefix = [executable, "run"]
    for (const item of policy.writable) prefix.push("--write", item)
    for (const item of [...policy.denyWrite, ...policy.denyWritePatterns]) prefix.push("--write-deny", item)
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
        filesystem: { denyRead: policy.denyRead, allowWrite: policy.writable, denyWrite: [...policy.denyWrite, ...policy.denyWritePatterns] },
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

/** The first tartaros that applies a pattern given to `--write-deny`. Older ones take it as a literal path, silently. */
export const TARTAROS_MIN = "0.1.0-alpha.30"

/**
 * Asks tartaros, without running anything, whether a pattern given to `--write-deny` denies a path it matches. Versions
 * before 0.1.0-alpha.30 answer "allowed": they take the pattern as a literal path and protect nothing with it. The answer
 * is the capability itself, so a build that still reports an older version number is judged by what it does.
 */
export async function checkPatterns(executable: string, dir: string) {
  // A protected name, not an arbitrary one: on Linux tartaros holds a new match of a `**` pattern only where its
  // trust-handoff set holds that name (tartaros docs/limits.md), which covers every name the plugin protects but not a made-up one.
  const marker = ".opencode"
  const args = ["why", "write", path.join(dir, "a", marker, "f"), "--write", dir, "--write-deny", `${dir}/**/${marker}/**`]
  const out = await new Promise<string>((resolve) =>
    execFile(executable, args, { timeout: 15_000, encoding: "utf8" }, (_error, stdout, stderr) => resolve(`${stdout}${stderr}`)),
  )
  if (/: denied\b/.test(out)) return
  const version = await new Promise<string>((resolve) =>
    execFile(executable, ["--version"], { timeout: 15_000, encoding: "utf8" }, (_error, stdout) => resolve(stdout.trim())),
  )
  throw new Error(
    `${version || executable} does not apply patterns in --write-deny, so the protected names in subdirectories would stay writable; ` +
      `it needs tartaros ${TARTAROS_MIN} or later (npm i -g @carlostapiacl/tartaros, or set "bin")`,
  )
}

/**
 * Run inside the sandbox, once per protected path: tries to write it and undoes what it made (a new file in a
 * directory, removed; a zero-byte append to a file; an absent path made with its missing parents, all removed). Prints
 * 1 when the write failed, the path is held, and 0 when it went through.
 */
const HELD_PROBE = `for p do
  if [ -d "$p" ]; then
    f="$p/.oas-probe.$$"
    if ( : > "$f" ) 2>/dev/null; then rm -f "$f"; echo 0; else echo 1; fi
  elif [ -e "$p" ] || [ -L "$p" ]; then
    if ( : >> "$p" ) 2>/dev/null; then echo 0; else echo 1; fi
  else
    t="$p"
    while [ ! -e "$t" ] && [ ! -L "$t" ]; do t=$(dirname "$t"); done
    d=$(dirname "$p")
    if mkdir -p "$d" 2>/dev/null && mkdir "$p" 2>/dev/null; then rmdir "$p"; r=0; else r=1; fi
    while [ "$d" != "$t" ]; do rmdir "$d" 2>/dev/null; d=$(dirname "$d"); done
    echo $r
  fi
done`

/**
 * Runs a command through the engine that tries to write each protected path, and returns the paths it could write.
 * A sandbox that cannot start that command will not start the agent's, and one that lets it write a protected path
 * does not hold what the policy asks (an engine can report itself active and still leave a path inside a writable
 * root open). The probe runs in its own process group, killed on timeout and after it exits, so no helper the engine
 * started outlives it.
 */
export async function probe(engine: Engine, cwd: string, protectedPaths: readonly string[] = []): Promise<string[]> {
  const [file, ...args] = engine.prefix
  return await new Promise<string[]>((resolve, reject) => {
    const child = spawn(file, [...args, "/bin/sh", "-c", HELD_PROBE, "oas-probe", ...protectedPaths], {
      cwd,
      env: { ...process.env, ...engine.env },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 64_000) stdout += chunk.toString()
    })
    let stderr = ""
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString()
    })
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL")
      } catch {}
    }
    const timer = setTimeout(() => {
      killGroup()
      reject(new Error(`${engine.name} did not finish its test command within 15 s`))
    }, 15_000)
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    // "close" waits for stdout; the group is killed on "exit", so a helper holding the pipes open is gone by then.
    child.on("exit", () => killGroup())
    child.on("close", (code, signal) => {
      clearTimeout(timer)
      if (code !== 0) return reject(Object.assign(new Error(`${engine.name} exited with ${code ?? signal}`), { stderr }))
      const answers = stdout.trim().split("\n")
      resolve(protectedPaths.filter((_, i) => answers[i] !== "1"))
    })
  })
}

/**
 * What holding the protected paths costs on this host, as tartaros reports it (`explain --json`,
 * `confinement.readonly[].note`, 0.1.0-alpha.33 and later): on Linux without a mount namespace, the directories in
 * which nothing new can be created. One line per distinct cost. Empty for srt, for an older tartaros and on any error:
 * the probe has already checked that every path is held, so this only adds what it costs.
 */
export async function costs(engine: Engine): Promise<string[]> {
  if (engine.name !== "tartaros") return []
  const [file, , ...rest] = engine.prefix
  const flags = rest.slice(0, rest.lastIndexOf("--"))
  const out = await new Promise<string>((resolve) =>
    execFile(file, ["explain", "--json", ...flags], { timeout: 15_000, encoding: "utf8", maxBuffer: 4 << 20 }, (_error, stdout) => resolve(stdout)),
  )
  try {
    const entries: unknown = JSON.parse(out)?.confinement?.readonly
    if (!Array.isArray(entries)) return []
    return [...new Set(entries.map((entry) => entry?.note).filter((note): note is string => typeof note === "string" && note !== ""))]
  } catch {
    return []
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
