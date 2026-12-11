// The TUI part. OpenCode compiles this file with Solid when it loads it, so it ships as source.
// It only shows what the server part reports: the sandbox works the same without it.
import { createSignal } from "solid-js"
import { STATUS } from "./dist/rpc.js"

const ID = "opencode-any-sandbox"

function label(status) {
  if (!status) return "sandbox: ..."
  if (status.state === "unknown") return "sandbox: status unavailable"
  if (status.state === "blocked") return `sandbox: ${status.engine} failed, commands blocked`
  if (status.state === "off") return `sandbox: off (${status.engine} failed)`
  const network = status.network === "none" ? "no network" : status.network === "open" ? "network open" : "allowlist"
  return `sandbox: ${status.engine} · ${network}`
}

function details(status, format) {
  if (!status || status.state === "unknown") return "The server part of opencode-any-sandbox did not answer, so the current state is unknown."
  if (status.state !== "on") return `${label(status)}\n\n${status.reason ?? ""}`
  const place = (item) =>
    item === status.project ? "the project" : item === status.scratch ? "$TMPDIR" : format(item)
  // Protected paths are a few names repeated under each writable root: show the names once.
  const names = [...new Set((status.protected ?? []).map((item) => {
    const root = (status.writable ?? []).find((dir) => item.startsWith(dir + "/"))
    return root ? item.slice(root.length + 1) : format(item)
  }))]
  // OpenTUI wraps long lines at dots, so lists go in two columns, one path per cell.
  const columns = (items) => {
    const rows = []
    for (let i = 0; i < items.length; i += 2) rows.push(`  ${items[i].padEnd(26)}${items[i + 1] ?? ""}`.trimEnd())
    return rows.join("\n")
  }
  return [
    `Engine   ${status.engine}`,
    `Network  ${status.network === "none" ? "none" : status.network === "open" ? "open" : `only ${status.network}`}`,
    `Writable ${(status.writable ?? []).map(place).join(", ")}`,
    `Blocked  ${status.blocked} so far`,
    "",
    "Read-only inside the writable places:",
    columns(names),
    "",
    "Unreadable:",
    columns((status.denyRead ?? []).map(format)),
    ...((status.costs ?? []).length ? ["", "On this host:", ...status.costs.map((cost) => `  ${cost}`)] : []),
  ].join("\n")
}

export default {
  id: ID,
  async setup(ctx) {
    const server = ctx.client.rpc(STATUS)
    const fallback = () => (ctx.location ?? ctx.data?.location?.default?.())?.directory
    // Each session belongs to a Location (a project directory) with its own sandbox: state is kept per directory.
    const directoryOf = (sessionID) => (sessionID && ctx.data.session.get(sessionID)?.location?.directory) || fallback()
    const visible = () => {
      const route = ctx.ui.router.current()
      return route.type === "session" ? directoryOf(route.sessionID) : fallback()
    }
    const states = new Map()
    const entry = (directory) => {
      let item = states.get(directory)
      if (!item) {
        const [get, set] = createSignal(undefined)
        item = { get, set }
        states.set(directory, item)
        queueMicrotask(() => refresh(directory))
      }
      return item
    }
    let disposed = false

    const refresh = async (directory) => {
      if (!directory || disposed) return false
      const item = entry(directory)
      const before = item.get()?.state
      try {
        const next = await server.status({}, { location: { directory } })
        if (disposed) return false
        item.set(next)
        // Warn when the sandbox stops protecting this directory, not on every refresh.
        if (next.state !== "on" && before !== next.state && directory === visible())
          ctx.ui.toast.show({
            variant: next.state === "blocked" ? "error" : "warning",
            title: "Sandbox",
            message: next.state === "blocked" ? `Shell commands are blocked: ${next.reason}` : `Shell commands run unconfined: ${next.reason}`,
          })
        return true
      } catch {
        // Never keep showing a state that may no longer be true.
        if (!disposed && item.get()) item.set({ state: "unknown" })
        return false
      }
    }

    let stopEvents = () => {}
    const listen = () => {
      stopEvents()
      stopEvents = server.events.on("blocked", (event) => {
        const directory = event.location?.directory
        void refresh(directory)
        // Only the project on screen: another project's blocks show when you open it, in its counter.
        if (directory && directory !== visible()) return
        ctx.ui.toast.show({ variant: "warning", title: "Sandbox blocked", message: event.data.message, sessionID: event.data.sessionID })
      })
    }
    listen()
    // After the server restarts, subscribe again and ask again.
    let stopConnected = () => {}
    try {
      stopConnected = ctx.data.on("server.connected", () => {
        listen()
        for (const directory of states.keys()) void refresh(directory)
      })
    } catch {}
    const poll = setInterval(() => void refresh(visible()), 30_000)

    const color = (state) => {
      const text = ctx.theme.text
      if (state === "on") return text.feedback?.success?.base ?? text.muted
      if (state === "blocked") return text.feedback?.error?.base ?? text.base
      if (state === "off") return text.feedback?.warning?.base ?? text.base
      return text.faint ?? text.muted
    }
    const unclaim = ctx.ui.slot({
      append: "prompt.footer.status",
      render: (input) => {
        const status = () => {
          const directory = directoryOf(input.sessionID)
          return directory ? entry(directory).get() : undefined
        }
        return <text fg={color(status()?.state)}>{label(status())}</text>
      },
    })

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: `${ID}.status`,
          title: "Sandbox status",
          description: "What the agent's shell can write, read and reach",
          group: "Sandbox",
          palette: true,
          slash: { name: "sandbox" },
          run: async () => {
            const directory = visible()
            // Show this query's answer, not an older one.
            const fresh = await refresh(directory)
            const status = fresh ? entry(directory).get() : undefined
            await ctx.ui.dialog.alert({ title: "Sandbox", message: details(status, (value) => ctx.ui.format.path(value)) })
          },
        },
      ],
    }))

    const first = fallback()
    if (first) await refresh(first)
    return () => {
      disposed = true
      clearInterval(poll)
      stopEvents()
      stopConnected()
      unclaim()
    }
  },
}
