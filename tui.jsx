// The TUI part. OpenCode compiles this file with Solid when it loads it, so it ships as source.
// It only shows what the server part reports: the sandbox works the same without it.
import { createSignal } from "solid-js"
import { STATUS } from "./dist/rpc.js"

const ID = "opencode-any-sandbox"

function label(status) {
  if (!status) return "sandbox: ..."
  if (status.state === "blocked") return `sandbox: ${status.engine} failed, commands blocked`
  if (status.state === "off") return `sandbox: off (${status.engine} failed)`
  const network = status.network === "none" ? "no network" : status.network === "open" ? "network open" : "allowlist"
  return `sandbox: ${status.engine} · ${network}`
}

function details(status, format) {
  if (!status) return "The server part of opencode-any-sandbox did not answer."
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
  ].join("\n")
}

export default {
  id: ID,
  async setup(ctx) {
    const location = ctx.location ?? ctx.data?.location?.default?.()
    const options = location ? { location } : undefined
    const server = ctx.client.rpc(STATUS)
    const [status, setStatus] = createSignal(undefined)
    let warned = false

    const refresh = async () => {
      try {
        const next = await server.status({}, options)
        setStatus(next)
        if (!warned && next.state !== "on") {
          warned = true
          ctx.ui.toast.show({
            variant: next.state === "blocked" ? "error" : "warning",
            title: "Sandbox",
            message: next.state === "blocked" ? `Shell commands are blocked: ${next.reason}` : `Shell commands run unconfined: ${next.reason}`,
          })
        }
        return true
      } catch {
        return false
      }
    }
    // The server may still be starting when the TUI loads: try again for a while.
    let timer
    const first = async (attempt = 0) => {
      if (!(await refresh()) && attempt < 15) timer = setTimeout(() => first(attempt + 1), 2000)
    }

    const stop = server.events.on("blocked", (event) => {
      ctx.ui.toast.show({ variant: "warning", title: "Sandbox blocked", message: event.data.message, sessionID: event.data.sessionID })
      void refresh()
    })

    const color = () => {
      const text = ctx.theme.text
      const state = status()?.state
      if (state === "on") return text.feedback?.success?.base ?? text.muted
      if (state === "blocked") return text.feedback?.error?.base ?? text.base
      if (state === "off") return text.feedback?.warning?.base ?? text.base
      return text.faint ?? text.muted
    }
    const badge = () => <text fg={color()}>{label(status())}</text>
    const unclaim = ctx.ui.slot({ append: "prompt.footer.status", render: badge })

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
            await refresh()
            await ctx.ui.dialog.alert({ title: "Sandbox", message: details(status(), (value) => ctx.ui.format.path(value)) })
          },
        },
      ],
    }))

    await first()
    return () => {
      clearTimeout(timer)
      stop()
      unclaim()
    }
  },
}
