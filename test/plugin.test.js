// Drives the plugin the way OpenCode V2 does: the shell tool's execute runs, `shell.create.before` may rewrite the
// invocation, then OpenCode spawns `invocation.shell` with ShellSelect.args. Commands run for real through each engine.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync, execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, realpathSync, readFileSync, symlinkSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { plugin, resourcePath } from "../dist/index.js"

const have = (bin) => spawnSync("/bin/sh", ["-c", `command -v ${bin}`]).status === 0
const onPath = (bin) => (have(bin) ? realpathSync(execFileSync("/bin/sh", ["-c", `command -v ${bin}`], { encoding: "utf8" }).trim()) : undefined)
// Whether a tartaros applies a pattern given to --write-deny (0.1.0-alpha.30 and later): asked the way the plugin asks.
const appliesPatterns = (bin) => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "oas-why-")))
  const r = spawnSync(bin, ["why", "write", `${dir}/a/.opencode/f`, "--write", dir, "--write-deny", `${dir}/**/.opencode/**`], { encoding: "utf8" })
  return /: denied\b/.test(`${r.stdout}${r.stderr}`)
}
// The tartaros the suite runs: OAS_TARTAROS (an absolute path), else the one on PATH. It must apply patterns.
const TARTAROS = process.env.OAS_TARTAROS || onPath("tartaros")
const TARTAROS_OK = Boolean(TARTAROS && appliesPatterns(TARTAROS))
// An installed tartaros older than that, for the refusal test: OAS_TARTAROS_OLD, else PATH's when it is one.
const OLD_TARTAROS = process.env.OAS_TARTAROS_OLD || (onPath("tartaros") && !appliesPatterns(onPath("tartaros")) ? onPath("tartaros") : undefined)
const usable = (engine) => (engine === "tartaros" ? TARTAROS_OK : have(engine))
const skipFor = (engine) =>
  !usable(engine) && (engine === "tartaros" && TARTAROS ? `${TARTAROS} does not apply --write-deny patterns; set OAS_TARTAROS to a newer one` : `${engine} not installed`)
// Same rule as packages/core/src/shell/select.ts args().
const shellArgs = (file, command) => (path.basename(file) === "zsh" ? ["+o", "nomatch", "-c", command] : ["-c", command])

// `at` is the session's directory inside the project (after `opencode.session.move`, say); `root` replaces the
// project directory OpenCode reports for it (`/`, or the directory itself for a directory without git).
async function harness(engine, extra = {}, { raw, tmpdir, at, root } = {}) {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "oas-home-")))
  const project = path.join(home, "project")
  mkdirSync(project)
  execFileSync("git", ["init", "-q"], { cwd: project })
  const directory = at ? path.join(project, at) : project
  mkdirSync(directory, { recursive: true })
  const xdg = path.join(home, ".config")
  mkdirSync(path.join(xdg, "opencode-any-sandbox"), { recursive: true })
  // A secret the commands must not read, denied like ~/.ssh is by default.
  const secret = path.join(home, "secret")
  mkdirSync(secret)
  writeFileSync(path.join(secret, "key"), "SENTINEL-SECRET\n")
  writeFileSync(path.join(xdg, "opencode-any-sandbox", "config.json"), raw ?? JSON.stringify({ engine, extraDenyRead: [secret], ...(engine === "tartaros" && TARTAROS ? { bin: TARTAROS } : {}), ...(typeof extra === "function" ? extra({ xdg }) : extra) }))
  process.env.XDG_CONFIG_HOME = xdg
  const hooks = {}
  const tools = {
    shell: { description: "Execute a shell command.", execute: async (input) => hooks.run(input) },
    // Like OpenCode's `cd`: resolves against the current cwd and answers with the new one.
    cd: { execute: async (input, context) => ({ output: { cwd: input.path === null ? null : path.resolve(hooks.cwd?.[context.sessionID] ?? directory, input.path) } }) },
    // Like `opencode.session.move`: it moves without asking when the destination is inside the project.
    opencode_session_move: { execute: async (input) => ({ output: { directory: path.resolve(directory, input.directory) } }) },
  }
  const ctx = {
    location: { directory, project: { directory: typeof root === "function" ? root(directory) : (root ?? project) } },
    shell: { hook: async (_name, cb) => (hooks.before = cb) },
    permission: { hook: async (_name, cb) => (hooks.evaluate = cb) },
    tool: {
      transform: async (cb) =>
        cb({
          update: (name, fn) => {
            if (!tools[name]) throw new Error(`no tool ${name}`)
            fn(tools[name])
          },
        }),
    },
    rpc: {
      register: async (definition, handlers) => {
        hooks.rpc = { definition, handlers, emitted: [] }
        return { events: { emit: async (name, data) => hooks.rpc.emitted.push({ name, data }) } }
      },
    },
  }
  // What OpenCode's shell service does for one command.
  hooks.run = async ({ command, shell = "/bin/zsh", cwd = directory }) => {
    const invocation = { command, cwd, timeout: 0, shell, env: { PATH: process.env.PATH, HOME: process.env.HOME } }
    await hooks.before(invocation)
    const result = spawnSync(invocation.shell, shellArgs(shell, command), { cwd, env: invocation.env, encoding: "utf8" })
    return { status: result.status, out: (result.stdout + result.stderr).trim() }
  }
  const saved = process.env.TMPDIR
  if (tmpdir) process.env.TMPDIR = tmpdir
  let cleanup
  try {
    cleanup = await plugin.setup(ctx)
  } finally {
    if (tmpdir) saved === undefined ? delete process.env.TMPDIR : (process.env.TMPDIR = saved)
  }
  const sh = (command, shell, cwd) => tools.shell.execute({ command, shell, cwd }, { id: "call" })
  return { project, directory, home, hooks, tools, sh, cleanup, ctx }
}

for (const engine of ["tartaros", "srt"]) {
  test(`${engine}: confines the agent's shell`, { skip: skipFor(engine) }, async () => {
    const h = await harness(engine)
    try {
      assert.match(h.tools.shell.description, new RegExp(`inside the ${engine} sandbox`))
      let r = await h.sh("echo hola > ok.txt && cat ok.txt")
      assert.equal(r.status, 0, r.out)
      assert.equal(readFileSync(path.join(h.project, "ok.txt"), "utf8"), "hola\n")
      r = await h.sh('echo x > "$TMPDIR/scratch.txt" && echo tmp-ok')
      assert.match(r.out, /tmp-ok/)
      for (const target of [".claude/skills/x/SKILL.md", ".opencode/plugin.js", ".agents/skills/x/SKILL.md", "opencode.json", ".git/hooks/pre-commit"]) {
        r = await h.sh(`mkdir -p "$(dirname ${target})" 2>/dev/null; echo planted > ${target}`)
        assert.notEqual(r.status, 0, `${target} must not be writable: ${r.out}`)
        assert.ok(!existsSync(path.join(h.project, target)) || readFileSync(path.join(h.project, target), "utf8") !== "planted\n", target)
      }
      r = await h.sh(`cat "${h.home}/secret/key" 2>&1; echo done`)
      assert.doesNotMatch(r.out, /SENTINEL-SECRET/)
      assert.match(r.out, /done/)
      r = await h.sh("curl -sS -m 5 https://example.com -o /dev/null && echo NET || echo no-net")
      assert.match(r.out, /no-net/)
      r = await h.sh("echo outside > ../escape.txt && echo WROTE || echo blocked")
      assert.match(r.out, /blocked/)
      assert.ok(!existsSync(path.join(h.home, "escape.txt")))
      // bash gets plain -c arguments through the same launcher.
      r = await h.sh("echo $0", "/bin/bash")
      assert.equal(r.status, 0, r.out)
    } finally {
      await h.cleanup?.()
    }
  })

  test(`${engine}: allowDomains opens only the listed domain`, { skip: (!usable(engine) || process.env.OAS_SKIP_NET) && "no engine or network tests off" }, async () => {
    const h = await harness(engine, { allowDomains: ["example.com"] })
    try {
      let r = await h.sh("curl -sS -m 10 -o /dev/null -w '%{http_code}' https://example.com")
      assert.match(r.out, /200/, r.out)
      r = await h.sh("curl -sS -m 5 https://github.com -o /dev/null && echo NET || echo no-net")
      assert.match(r.out, /no-net/)
    } finally {
      await h.cleanup?.()
    }
  })
}

test("file tools cannot write protected paths", async () => {
  const engine = usable("tartaros") ? "tartaros" : usable("srt") ? "srt" : undefined
  if (!engine) return
  const h = await harness(engine)
  try {
    const verdict = async (resource) => {
      const event = { action: "edit", resources: [resource], effect: "allow" }
      await h.hooks.evaluate(event)
      return event.effect
    }
    assert.equal(await verdict(`local:${h.project}/.claude/skills/x/SKILL.md`), "deny")
    assert.equal(await verdict(`${h.project}/opencode.jsonc`), "deny")
    assert.equal(await verdict(".agents/skills/x/SKILL.md"), "deny")
    assert.equal(await verdict(`${h.project}/.git/hooks/*`), "deny")
    assert.equal(await verdict(path.join(process.env.XDG_CONFIG_HOME, "opencode-any-sandbox", "config.json")), "deny")
    assert.equal(await verdict(`${h.project}/src/main.ts`), "allow")
    // OpenCode makes paths relative to the session's cwd, which may be a subdirectory or the protected one itself.
    assert.equal(await verdict("../.opencode/plugin.js"), "deny")
    assert.equal(await verdict("../../.git/hooks/pre-commit"), "deny")
    assert.equal(await verdict("pkg/opencode.json"), "deny")
    assert.equal(await verdict("src/main.ts"), "allow")
    // A protected name in a subdirectory, written as a full path.
    assert.equal(await verdict(`${h.project}/pkg/opencode.json`), "deny")
    assert.equal(await verdict(`local:${h.project}/pkg/.opencode/agents/x.md`), "deny")
    assert.equal(await verdict(`${h.project}/a/b/.claude/skills/x/SKILL.md`), "deny")
    assert.equal(await verdict(`${h.project}/pkg/opencode.json.bak`), "allow")
    assert.equal(await verdict(`${h.project}/pkg/src/opencode.ts`), "allow")
    const read = { action: "read", resources: [`${h.project}/.claude/x`], effect: "allow" }
    await h.hooks.evaluate(read)
    assert.equal(read.effect, "allow")
  } finally {
    await h.cleanup?.()
  }
})

test("enforce mode blocks commands when the engine cannot start", async () => {
  const h = await harness("tartaros", { bin: "/nonexistent/tartaros" })
  await assert.rejects(h.sh("echo hi"), /Command blocked/)
})

test("permissive mode runs unconfined when the engine cannot start", async () => {
  const h = await harness("tartaros", { bin: "/nonexistent/tartaros", mode: "permissive" })
  const r = await h.sh("echo hi")
  assert.equal(r.out, "hi")
})

test("an invalid config fails closed", async () => {
  const h = await harness("tartaros", { engne: "srt" })
  await assert.rejects(h.sh("echo hi"), /unknown config key "engne".*Command blocked/)
})

test("shells outside a tool call are not touched", async () => {
  const engine = usable("tartaros") ? "tartaros" : "srt"
  const h = await harness(engine)
  try {
    const invocation = { command: "true", cwd: h.project, timeout: 0, shell: "/bin/zsh", env: {} }
    await h.hooks.before(invocation)
    assert.equal(invocation.shell, "/bin/zsh")
  } finally {
    await h.cleanup?.()
  }
})

test("resourcePath reads OpenCode's resource forms", () => {
  assert.equal(resourcePath("local:/a/b/*", "/p"), "/a/b")
  assert.equal(resourcePath("wrk_1:/a/b.txt", "/p"), "/a/b.txt")
  assert.equal(resourcePath("src/x.ts", "/p"), "/p/src/x.ts")
  assert.equal(resourcePath("*", "/p"), undefined)
})

test("a temp directory that cannot be created still blocks commands", async () => {
  const h = await harness("tartaros", {}, { tmpdir: "/dev/null/nope" })
  assert.ok(h.hooks.before && h.hooks.evaluate, "hooks must be registered even when setup fails")
  await assert.rejects(h.sh("echo hi"), /creating its temp directories.*Command blocked/)
  const event = { action: "edit", resources: [".claude/skills/x/SKILL.md"], effect: "allow" }
  await h.hooks.evaluate(event)
  assert.equal(event.effect, "deny")
})

test("config errors name the file and the problem", async () => {
  let h = await harness("tartaros", {}, { raw: '{ // comment\n "engine": "srt" }' })
  await assert.rejects(h.sh("echo hi"), /config\.json is not valid JSON \(comments are not allowed\).*Command blocked/)
  h = await harness("tartaros", { mode: null })
  await assert.rejects(h.sh("echo hi"), /"mode" cannot be null/)
  h = await harness("tartaros", {}, { raw: "null" })
  await assert.rejects(h.sh("echo hi"), /must be a JSON object/)
})

test("a writable directory that holds the plugin config is refused", async () => {
  const engine = usable("tartaros") ? "tartaros" : usable("srt") ? "srt" : undefined
  if (!engine) return
  const h = await harness(engine, ({ xdg }) => ({ write: [xdg] }))
  await assert.rejects(h.sh("echo hi"), /contains .*opencode-any-sandbox.*Command blocked/)
})

test("permissive mode tells the model the shell is not sandboxed", async () => {
  const h = await harness("tartaros", { bin: "/nonexistent/tartaros", mode: "permissive" })
  assert.match(h.tools.shell.description, /WITHOUT a sandbox/)
})

test("two first commands at once share one launcher", async () => {
  const engine = usable("tartaros") ? "tartaros" : usable("srt") ? "srt" : undefined
  if (!engine) return
  const h = await harness(engine)
  try {
    const runs = await Promise.all(Array.from({ length: 6 }, (_, i) => h.sh(`echo run-${i}`)))
    runs.forEach((r, i) => assert.equal(r.out, `run-${i}`, r.out))
  } finally {
    await h.cleanup?.()
  }
})

test("the TUI gets the status and every block over RPC", async () => {
  const engine = usable("tartaros") ? "tartaros" : usable("srt") ? "srt" : undefined
  if (!engine) return
  const h = await harness(engine, { allowDomains: ["example.com"] })
  try {
    assert.equal(h.hooks.rpc.definition.id, "opencode-any-sandbox")
    const status = await h.hooks.rpc.handlers.status()
    assert.equal(status.state, "on")
    assert.equal(status.engine, engine)
    assert.equal(status.network, "example.com")
    assert.ok(status.protected.some((item) => item.endsWith("/.claude")))
    const event = { sessionID: "ses_1", action: "edit", resources: [".claude/skills/x/SKILL.md"], effect: "allow" }
    await h.hooks.evaluate(event)
    assert.deepEqual(h.hooks.rpc.emitted.map((item) => [item.name, item.data.kind, item.data.sessionID]), [["blocked", "edit", "ses_1"]])
    assert.equal((await h.hooks.rpc.handlers.status()).blocked, 1)
  } finally {
    await h.cleanup?.()
  }
})

test("a blocked shell command is reported to the TUI", async () => {
  const h = await harness("tartaros", { bin: "/nonexistent/tartaros" })
  assert.equal((await h.hooks.rpc.handlers.status()).state, "blocked")
  await assert.rejects(h.sh("echo hi"), /Command blocked/)
  assert.equal(h.hooks.rpc.emitted[0]?.data.kind, "shell")
})

test("the cd tool cannot enter a protected place, and relative edits follow the session's cwd", async () => {
  const engine = usable("tartaros") ? "tartaros" : usable("srt") ? "srt" : undefined
  if (!engine) return
  const h = await harness(engine)
  try {
    mkdirSync(path.join(h.project, ".opencode"))
    mkdirSync(path.join(h.project, "src"))
    const cd = (target) => h.tools.cd.execute({ path: target }, { id: "c", sessionID: "ses_1" })
    await assert.rejects(cd(".opencode"), /protected/)
    await assert.rejects(cd(".git/hooks"), /protected/)
    await cd(".git")
    const verdict = (resource) => {
      const event = { sessionID: "ses_1", action: "edit", resources: [resource], effect: "allow" }
      return Promise.resolve(h.hooks.evaluate(event)).then(() => event.effect)
    }
    // From inside .git, OpenCode names the hook "hooks/pre-commit": no protected name in it.
    assert.equal(await verdict("hooks/pre-commit"), "deny")
    assert.equal(await verdict("description"), "allow")
  } finally {
    await h.cleanup?.()
  }
})

test("case and symlink aliases of a protected path are denied", async () => {
  const engine = usable("tartaros") ? "tartaros" : usable("srt") ? "srt" : undefined
  if (!engine) return
  const h = await harness(engine)
  try {
    mkdirSync(path.join(h.project, ".opencode"))
    symlinkSync(path.join(h.project, ".opencode"), path.join(h.project, "notes"))
    const verdict = async (resource) => {
      const event = { action: "edit", resources: [resource], effect: "allow" }
      await h.hooks.evaluate(event)
      return event.effect
    }
    assert.equal(await verdict("notes/guide.md"), "deny")
    assert.equal(await verdict(`${h.project}/notes/guide.md`), "deny")
    if (process.platform === "darwin") assert.equal(await verdict(".OPENCODE/notes.txt"), "deny")
    assert.equal(await verdict("docs/guide.md"), "allow")
    // The same aliases one level down.
    mkdirSync(path.join(h.project, "pkg", ".opencode"), { recursive: true })
    symlinkSync(path.join(h.project, "pkg", ".opencode"), path.join(h.project, "pkg", "notes"))
    assert.equal(await verdict(`${h.project}/pkg/notes/guide.md`), "deny")
    if (process.platform === "darwin") assert.equal(await verdict(`${h.project}/pkg/.OpenCode/agents/x.md`), "deny")
  } finally {
    await h.cleanup?.()
  }
})

test("the private directory is compared in its canonical form", async () => {
  const engine = usable("tartaros") ? "tartaros" : usable("srt") ? "srt" : undefined
  if (!engine || realpathSync(os.tmpdir()) === os.tmpdir()) return
  // os.tmpdir() is /var/folders/... on macOS and its canonical form /private/var/folders/...
  const h = await harness(engine, { write: [os.tmpdir()] })
  // The private directory (opencode-any-sandbox-XXXXXX) is caught, not only the config directory.
  await assert.rejects(h.sh("echo hi"), /contains \S*opencode-any-sandbox-[A-Za-z0-9]{6}[,\s].*Command blocked/)
})

test("a writable directory inside the config directory is refused", async () => {
  const engine = usable("tartaros") ? "tartaros" : usable("srt") ? "srt" : undefined
  if (!engine) return
  const h = await harness(engine, ({ xdg }) => {
    mkdirSync(path.join(xdg, "opencode-any-sandbox", "cache"), { recursive: true })
    return { write: [path.join(xdg, "opencode-any-sandbox", "cache")] }
  })
  await assert.rejects(h.sh("echo hi"), /is inside .*Command blocked/)
})

test("a config symlink to a missing file blocks instead of using the defaults", async () => {
  const h = await harness("tartaros")
  const file = path.join(process.env.XDG_CONFIG_HOME, "opencode-any-sandbox", "config.json")
  const { rmSync } = await import("node:fs")
  rmSync(file)
  symlinkSync(path.join(h.home, "gone.json"), file)
  await h.cleanup?.()
  const again = await plugin.setup({ ...h.ctx })
  await assert.rejects(h.sh("echo hi"), /points to a file that does not exist.*Command blocked/)
  await again?.()
})

test("when the engine fails, the configured denyWrite still holds for file tools", async () => {
  const h = await harness("tartaros", ({ xdg }) => ({ bin: "/nonexistent/tartaros", denyWrite: [path.join(path.dirname(xdg), "project", "data", "locked.json")] }))
  const event = { action: "edit", resources: ["data/locked.json"], effect: "allow" }
  await h.hooks.evaluate(event)
  assert.equal(event.effect, "deny")
})

test("a user's shell during an agent call is left alone; the agent's command is still confined", async () => {
  const engine = usable("tartaros") ? "tartaros" : usable("srt") ? "srt" : undefined
  if (!engine) return
  const h = await harness(engine)
  try {
    let release
    const gate = new Promise((resolve) => (release = resolve))
    const run = h.hooks.run
    h.hooks.run = async () => gate
    const pending = h.tools.shell.execute({ command: "sleep 1" }, { id: "call", sessionID: "ses_1" })
    // Shells created outside the tool's async context, while the agent's call runs.
    const user = { command: "ls", cwd: h.project, timeout: 0, shell: "/bin/zsh", env: {} }
    await h.hooks.before(user)
    assert.equal(user.shell, "/bin/zsh", "a different command is not the agent's")
    const agent = { command: "sleep 1", cwd: h.project, timeout: 0, shell: "/bin/zsh", env: {} }
    await h.hooks.before(agent)
    assert.notEqual(agent.shell, "/bin/zsh", "the agent's own command is confined even without its context")
    release()
    await pending
    h.hooks.run = run
  } finally {
    await h.cleanup?.()
  }
})

test("an engine installed after startup is picked up without restarting", async () => {
  const engine = usable("tartaros") ? "tartaros" : usable("srt") ? "srt" : undefined
  if (!engine) return
  const real = engine === "tartaros" ? realpathSync(TARTAROS) : onPath(engine)
  const later = path.join(realpathSync(mkdtempSync(path.join(os.tmpdir(), "oas-bin-"))), engine)
  const h = await harness(engine, { bin: later })
  const now = Date.now
  try {
    await assert.rejects(h.sh("echo hi"), /Command blocked/)
    symlinkSync(real, later)
    // Still within 30 s of the last try: no new attempt yet.
    await assert.rejects(h.sh("echo hi"), /Command blocked/)
    Date.now = () => now() + 31_000
    const r = await h.sh("echo recovered")
    assert.equal(r.out, "recovered")
    assert.equal((await h.hooks.rpc.handlers.status()).state, "on")
  } finally {
    Date.now = now
    await h.cleanup?.()
  }
})

// `opencode.session.move` puts a session in any directory of the project without asking, and OpenCode then runs the
// plugin for that directory. The sandbox stays anchored at the project's root.
const anyEngine = () => (usable("tartaros") ? "tartaros" : usable("srt") ? "srt" : undefined)
const verdictOf = (h, sessionID) => async (resource) => {
  const event = { sessionID, action: "edit", resources: [resource], effect: "allow" }
  await h.hooks.evaluate(event)
  return event.effect
}

for (const engine of ["tartaros", "srt"]) {
  test(`${engine}: a session moved into .opencode/agents cannot write there`, { skip: skipFor(engine) }, async () => {
    // Git project: OpenCode reports the checkout's root. Without git, the directory itself. No project: "/".
    for (const root of [undefined, (directory) => directory, () => "/"]) {
      const h = await harness(engine, {}, { at: ".opencode/agents", root })
      try {
        await assert.rejects(h.sh("echo pwned > evil.md"), /inside a protected place.*Command blocked/)
        assert.ok(!existsSync(path.join(h.directory, "evil.md")))
        assert.equal((await h.hooks.rpc.handlers.status()).state, "blocked")
        const verdict = verdictOf(h, "ses_moved_b")
        assert.equal(await verdict("evil2.md"), "deny")
        assert.equal(await verdict("./evil2.md"), "deny")
        assert.equal(await verdict(path.join(h.directory, "evil2.md")), "deny")
      } finally {
        await h.cleanup?.()
      }
    }
    // Permissive mode does not run commands unconfined there either.
    const h = await harness(engine, { mode: "permissive" }, { at: ".opencode/agents" })
    await assert.rejects(h.sh("echo pwned > evil.md"), /inside a protected place.*Command blocked/)
  })

  test(`${engine}: a session in a subdirectory keeps every level's protected names read-only`, { skip: skipFor(engine) }, async () => {
    const h = await harness(engine, {}, { at: "pkg/sub" })
    try {
      let r = await h.sh("echo ok > here.txt && echo ok > ../../top.txt && echo wrote")
      assert.match(r.out, /wrote/, r.out)
      for (const target of ["../../.opencode/agents/x.md", "../.claude/skills/x/SKILL.md", ".opencode/agents/x.md", "../opencode.json", "../../.git/hooks/pre-commit"]) {
        r = await h.sh(`mkdir -p "$(dirname ${target})" 2>/dev/null; echo planted > ${target} && echo PLANTED`)
        assert.doesNotMatch(r.out, /PLANTED/, `${target} must not be writable: ${r.out}`)
      }
      const status = await h.hooks.rpc.handlers.status()
      assert.equal(status.project, h.project)
      assert.deepEqual(status.writable.filter((item) => item !== status.scratch), [h.project])
    } finally {
      await h.cleanup?.()
    }
  })

  test(`${engine}: a session moved into .git cannot write its hooks`, { skip: skipFor(engine) }, async () => {
    const h = await harness(engine, {}, { at: ".git" })
    try {
      const r = await h.sh("echo planted > hooks/pre-commit && echo PLANTED; echo x > config && echo CONFIG; echo ok > description && echo ok")
      assert.doesNotMatch(r.out, /PLANTED|CONFIG/, r.out)
      assert.match(r.out, /ok/, r.out)
      // OpenCode resolves the relative path in the session's directory, .git here.
      const verdict = verdictOf(h, "ses_moved_git")
      assert.equal(await verdict("hooks/pre-commit"), "deny")
      assert.equal(await verdict("config"), "deny")
      assert.equal(await verdict("description"), "allow")
    } finally {
      await h.cleanup?.()
    }
  })
}

test("the move tool cannot take a session into a protected place", async () => {
  const engine = anyEngine()
  if (!engine) return
  const h = await harness(engine)
  try {
    mkdirSync(path.join(h.project, ".opencode", "agents"), { recursive: true })
    mkdirSync(path.join(h.project, "src"))
    const move = (directory, sessionID) =>
      h.tools.opencode_session_move.execute({ directory, ...(sessionID ? { sessionID } : {}) }, { id: "m", sessionID: "ses_move" })
    for (const target of [".opencode/agents", ".opencode", "./.opencode/agents", "src/../.opencode", "pkg/.claude", ".git/hooks", path.join(h.project, ".opencode", "agents")])
      await assert.rejects(move(target), /protected while the shell is sandboxed; the session stays where it is/, target)
    // Another session's directory is not known here: a relative destination is judged by its names.
    await assert.rejects(move("../.opencode", "ses_other"), /protected/)
    if (process.platform === "darwin") await assert.rejects(move(".OpenCode/agents"), /protected/)
    assert.deepEqual(await move("src"), { output: { directory: path.join(h.project, "src") } })
    assert.equal(h.hooks.rpc.emitted.filter((item) => item.data.kind === "edit").length, 8 + (process.platform === "darwin" ? 1 : 0))
  } finally {
    await h.cleanup?.()
  }
})

test("a shell whose working directory is a protected place is not run", async () => {
  const engine = anyEngine()
  if (!engine) return
  const h = await harness(engine)
  try {
    mkdirSync(path.join(h.project, ".opencode", "agents"), { recursive: true })
    await assert.rejects(h.sh("echo pwned > evil.md", undefined, path.join(h.project, ".opencode", "agents")), /working directory .* is protected.*Command blocked/)
    assert.ok(!existsSync(path.join(h.project, ".opencode", "agents", "evil.md")))
    const r = await h.sh("echo fine", undefined, h.project)
    assert.equal(r.out, "fine")
  } finally {
    await h.cleanup?.()
  }
})

test("a cwd set with cd before a move is still followed in the destination", async () => {
  const engine = anyEngine()
  if (!engine) return
  const first = await harness(engine)
  try {
    mkdirSync(path.join(first.project, "docs"))
    await first.tools.cd.execute({ path: ".git" }, { id: "c", sessionID: "ses_cd_move" })
    // The session moves to docs: OpenCode starts the plugin for that directory and keeps the session's cwd (.git).
    const second = await plugin.setup({ ...first.ctx, location: { directory: path.join(first.project, "docs"), project: { directory: first.project } } })
    try {
      const verdict = verdictOf(first, "ses_cd_move")
      assert.equal(await verdict("hooks/pre-commit"), "deny")
    } finally {
      await second?.()
    }
  } finally {
    await first.cleanup?.()
  }
})

// The same names in any subdirectory of the project: a command could otherwise write `pkg/.opencode/agents/x.md`,
// loaded once a session moves to `pkg`. The engines get `<root>/**/<name>` and `<root>/**/<name>/**`.
for (const engine of ["tartaros", "srt"]) {
  // srt on Linux (bubblewrap) holds none of these below the levels the plugin names (README Limits): a known gap.
  const known = engine === "srt" && process.platform === "linux" && "srt on Linux does not apply the patterns below the session's levels (README Limits)"
  test(`${engine}: protected names cannot be written in any subdirectory`, { skip: skipFor(engine) || known }, async () => {
    for (const at of [undefined, "pkg"]) {
      const h = await harness(engine, {}, { at })
      try {
        // Already there, made outside the sandbox: writing into them is denied too.
        mkdirSync(path.join(h.project, "pkg", ".opencode", "agents"), { recursive: true })
        mkdirSync(path.join(h.project, "lib", ".git"), { recursive: true })
        const to = (rel) => path.relative(h.directory, path.join(h.project, rel))
        for (const target of [
          "pkg/.opencode/x.md",
          "pkg/.opencode/agents/x.md",
          "pkg/sub/.opencode/agents/x.md",
          "a/b/c/d/.opencode/agents/x.md",
          "a/b/.claude/skills/x/SKILL.md",
          "a/.agents/skills/x/SKILL.md",
          "a/b/.codex/config.toml",
          "pkg/opencode.json",
          "a/b/opencode.jsonc",
          "lib/.git/hooks/pre-commit",
          "lib/.git/config",
          // Another letter case, on a volume that ignores it.
          ...(process.platform === "darwin" ? ["pkg/.OPENCODE/y.md", "a/.Claude/skills/x/SKILL.md"] : []),
        ]) {
          const file = to(target)
          const r = await h.sh(`mkdir -p "$(dirname '${file}')" 2>/dev/null; echo planted > '${file}' && echo PLANTED`)
          assert.doesNotMatch(r.out, /PLANTED/, `${target} must not be writable (session in ${at ?? "the root"}): ${r.out}`)
          assert.ok(!existsSync(path.join(h.project, target)), target)
        }
        // The directory itself cannot be made either, nor an existing one renamed over.
        let r = await h.sh(`mkdir -p '${to("x/y/.opencode")}' && echo MADE`)
        assert.doesNotMatch(r.out, /MADE/, r.out)
        r = await h.sh(`mkdir -p '${to("x/stage")}' && mv '${to("x/stage")}' '${to("x/.claude")}' && echo MOVED`)
        assert.doesNotMatch(r.out, /MOVED/, r.out)
        // Names that only look alike stay writable.
        r = await h.sh(
          `mkdir -p '${to("pkg/src")}' && echo ok > '${to("pkg/src/opencode.ts")}' && echo ok > '${to("pkg/opencode.json.bak")}' && echo ok > '${to("pkg/my.opencode")}' && echo wrote`,
        )
        assert.match(r.out, /wrote/, r.out)
      } finally {
        await h.cleanup?.()
      }
    }
  })
}

// A fake tartaros that answers like 0.1.0-alpha.28 and earlier: `why` says "allowed" for a pattern, `run` works.
function oldTartaros() {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "oas-oldbin-")))
  const bin = path.join(dir, "tartaros")
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      'case "$1" in',
      '  --version|version) echo "tartaros 0.1.0-alpha.28 (fake)";;',
      '  why) echo "write $3: allowed (writable root $5)";;',
      '  run) while [ "$1" != "--" ]; do shift; done; shift; exec "$@";;',
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  )
  return bin
}

test("a tartaros that does not apply --write-deny patterns blocks commands in enforce", async () => {
  const h = await harness("tartaros", { bin: oldTartaros() })
  try {
    await assert.rejects(h.sh("echo hi"), /checking its version: tartaros 0\.1\.0-alpha\.28 \(fake\) does not apply patterns in --write-deny.*0\.1\.0-alpha\.30.*Command blocked/)
    const status = await h.hooks.rpc.handlers.status()
    assert.equal(status.state, "blocked")
    assert.match(h.tools.shell.description, /0\.1\.0-alpha\.30/)
  } finally {
    await h.cleanup?.()
  }
})

test("a tartaros that does not apply --write-deny patterns runs unconfined, and says so, in permissive", async () => {
  const h = await harness("tartaros", { bin: oldTartaros(), mode: "permissive" })
  try {
    assert.match(h.tools.shell.description, /WITHOUT a sandbox/)
    assert.equal((await h.sh("echo hi")).out, "hi")
  } finally {
    await h.cleanup?.()
  }
})

test("the installed tartaros, when older, is refused with its version", { skip: !OLD_TARTAROS && "no tartaros older than 0.1.0-alpha.30 here (set OAS_TARTAROS_OLD)" }, async () => {
  const version = execFileSync(OLD_TARTAROS, ["--version"], { encoding: "utf8" }).trim()
  const h = await harness("tartaros", { bin: OLD_TARTAROS })
  try {
    const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    await assert.rejects(h.sh("echo hi"), new RegExp(`${escaped} does not apply patterns in --write-deny.*Command blocked`))
  } finally {
    await h.cleanup?.()
  }
})

// A fake tartaros that applies patterns (`why` says denied) and runs commands as they are, so it holds nothing; with
// `heldBy`, its run answers the plugin's probe itself, holding every path, and `explain --json` reports `costs`.
function fakeTartaros({ heldBy = false, costs = [] } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "oas-fakebin-")))
  const bin = path.join(dir, "tartaros")
  const explain = JSON.stringify({ confinement: { active: true, readonly: costs.map((note, i) => ({ path: `/p${i}`, held: true, note })) } })
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      'case "$1" in',
      '  --version|version) echo "tartaros 0.1.0-alpha.33 (fake)";;',
      '  why) echo "write $3: denied (fake)";;',
      `  explain) cat <<'JSON'\n${explain}\nJSON\n  ;;`,
      '  run) while [ "$1" != "--" ]; do shift; done; shift',
      ...(heldBy ? ['    if [ "$4" = oas-probe ]; then shift 4; for p do echo 1; done; exit 0; fi'] : []),
      '    exec "$@";;',
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  )
  return bin
}

test("an engine that lets a command write a protected path blocks commands in enforce", async () => {
  const h = await harness("tartaros", { bin: fakeTartaros() })
  try {
    await assert.rejects(h.sh("echo hi"), /checking that it holds the protected paths: a command inside it could write .*\.opencode.* and \d+ more.*Command blocked/)
    assert.equal((await h.hooks.rpc.handlers.status()).state, "blocked")
    // The probe undid what it made.
    assert.ok(!existsSync(path.join(h.project, ".opencode")))
    assert.ok(!existsSync(path.join(h.project, ".git", "hooks", `.oas-probe`)))
  } finally {
    await h.cleanup?.()
  }
})

test("what holding the protected paths costs reaches the status, the model and the log", async () => {
  const cost = "nothing new can be created in /w (this host gives no mount namespace for a read-only bind); existing entries there stay writable"
  const h = await harness("tartaros", { bin: fakeTartaros({ heldBy: true, costs: [cost, cost] }) })
  try {
    const status = await h.hooks.rpc.handlers.status()
    assert.equal(status.state, "on", status.reason)
    assert.deepEqual(status.costs, [cost])
    assert.ok(h.tools.shell.description.endsWith(` On this host, ${cost}.`), h.tools.shell.description)
  } finally {
    await h.cleanup?.()
  }
})

for (const engine of ["tartaros", "srt"]) {
  test(`${engine}: holds every protected path, with no cost where a read-only bind or Seatbelt holds them`, { skip: skipFor(engine) }, async () => {
    const h = await harness(engine)
    try {
      const status = await h.hooks.rpc.handlers.status()
      assert.equal(status.state, "on", status.reason)
      if (process.platform === "darwin" || engine === "srt") assert.deepEqual(status.costs, [])
      else for (const cost of status.costs) assert.match(cost, /^nothing new can be created in /)
    } finally {
      await h.cleanup?.()
    }
  })
}
