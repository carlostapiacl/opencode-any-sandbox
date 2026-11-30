// Drives the plugin the way OpenCode V2 does: the shell tool's execute runs, `shell.create.before` may rewrite the
// invocation, then OpenCode spawns `invocation.shell` with ShellSelect.args. Commands run for real through each engine.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync, execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, realpathSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { plugin, resourcePath } from "../dist/index.js"

const have = (bin) => spawnSync("/bin/sh", ["-c", `command -v ${bin}`]).status === 0
// Same rule as packages/core/src/shell/select.ts args().
const shellArgs = (file, command) => (path.basename(file) === "zsh" ? ["+o", "nomatch", "-c", command] : ["-c", command])

async function harness(engine, extra = {}, { raw, tmpdir } = {}) {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "oas-home-")))
  const project = path.join(home, "project")
  mkdirSync(project)
  execFileSync("git", ["init", "-q"], { cwd: project })
  const xdg = path.join(home, ".config")
  mkdirSync(path.join(xdg, "opencode-any-sandbox"), { recursive: true })
  // A secret the commands must not read, denied like ~/.ssh is by default.
  const secret = path.join(home, "secret")
  mkdirSync(secret)
  writeFileSync(path.join(secret, "key"), "SENTINEL-SECRET\n")
  writeFileSync(path.join(xdg, "opencode-any-sandbox", "config.json"), raw ?? JSON.stringify({ engine, extraDenyRead: [secret], ...(typeof extra === "function" ? extra({ xdg }) : extra) }))
  process.env.XDG_CONFIG_HOME = xdg
  const hooks = {}
  const tools = { shell: { description: "Execute a shell command.", execute: async (input) => hooks.run(input) } }
  const ctx = {
    location: { directory: project },
    shell: { hook: async (_name, cb) => (hooks.before = cb) },
    permission: { hook: async (_name, cb) => (hooks.evaluate = cb) },
    tool: { transform: async (cb) => cb({ update: (name, fn) => fn(tools[name]) }) },
    rpc: {
      register: async (definition, handlers) => {
        hooks.rpc = { definition, handlers, emitted: [] }
        return { events: { emit: async (name, data) => hooks.rpc.emitted.push({ name, data }) } }
      },
    },
  }
  // What OpenCode's shell service does for one command.
  hooks.run = async ({ command, shell = "/bin/zsh" }) => {
    const invocation = { command, cwd: project, timeout: 0, shell, env: { PATH: process.env.PATH, HOME: process.env.HOME } }
    await hooks.before(invocation)
    const result = spawnSync(invocation.shell, shellArgs(shell, command), { cwd: project, env: invocation.env, encoding: "utf8" })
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
  const sh = (command, shell) => tools.shell.execute({ command, shell }, { id: "call" })
  return { project, home, hooks, tools, sh, cleanup }
}

for (const engine of ["tartaros", "srt"]) {
  test(`${engine}: confines the agent's shell`, { skip: !have(engine) && `${engine} not installed` }, async () => {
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

  test(`${engine}: allowDomains opens only the listed domain`, { skip: (!have(engine) || process.env.OAS_SKIP_NET) && "no engine or network tests off" }, async () => {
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
  const engine = have("tartaros") ? "tartaros" : have("srt") ? "srt" : undefined
  if (!engine) return
  const h = await harness(engine)
  try {
    const verdict = (resource) => {
      const event = { action: "edit", resources: [resource], effect: "allow" }
      h.hooks.evaluate(event)
      return event.effect
    }
    assert.equal(verdict(`local:${h.project}/.claude/skills/x/SKILL.md`), "deny")
    assert.equal(verdict(`${h.project}/opencode.jsonc`), "deny")
    assert.equal(verdict(".agents/skills/x/SKILL.md"), "deny")
    assert.equal(verdict(`${h.project}/.git/hooks/*`), "deny")
    assert.equal(verdict(path.join(process.env.XDG_CONFIG_HOME, "opencode-any-sandbox", "config.json")), "deny")
    assert.equal(verdict(`${h.project}/src/main.ts`), "allow")
    // OpenCode makes paths relative to the session's cwd, which may be a subdirectory or the protected one itself.
    assert.equal(verdict("../.opencode/plugin.js"), "deny")
    assert.equal(verdict("../../.git/hooks/pre-commit"), "deny")
    assert.equal(verdict("pkg/opencode.json"), "deny")
    assert.equal(verdict("src/main.ts"), "allow")
    const read = { action: "read", resources: [`${h.project}/.claude/x`], effect: "allow" }
    h.hooks.evaluate(read)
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
  const engine = have("tartaros") ? "tartaros" : "srt"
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
  h.hooks.evaluate(event)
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
  const engine = have("tartaros") ? "tartaros" : have("srt") ? "srt" : undefined
  if (!engine) return
  const h = await harness(engine, ({ xdg }) => ({ write: [xdg] }))
  await assert.rejects(h.sh("echo hi"), /contains .*opencode-any-sandbox.*Command blocked/)
})

test("permissive mode tells the model the shell is not sandboxed", async () => {
  const h = await harness("tartaros", { bin: "/nonexistent/tartaros", mode: "permissive" })
  assert.match(h.tools.shell.description, /WITHOUT a sandbox/)
})

test("two first commands at once share one launcher", async () => {
  const engine = have("tartaros") ? "tartaros" : have("srt") ? "srt" : undefined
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
  const engine = have("tartaros") ? "tartaros" : have("srt") ? "srt" : undefined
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
    h.hooks.evaluate(event)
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
