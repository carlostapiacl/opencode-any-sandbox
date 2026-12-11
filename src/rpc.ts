/**
 * The contract between the server part and the TUI part. JSON Schemas keep it portable: the TUI imports this file as
 * plain JavaScript, with no schema library.
 */
export const STATUS = {
  id: "opencode-any-sandbox",
  methods: {
    status: {
      input: { type: "object" },
      output: { type: "object" },
    },
  },
  events: {
    /** A shell command or a file edit the plugin stopped. */
    blocked: { schema: { type: "object" } },
  },
} as const

export interface Status {
  /** on: commands run sandboxed. blocked: the engine failed and commands are refused. off: permissive, unconfined. */
  readonly state: "on" | "blocked" | "off"
  readonly engine: string
  readonly network?: string
  readonly reason?: string
  readonly project?: string
  readonly scratch?: string
  readonly writable?: readonly string[]
  readonly protected?: readonly string[]
  readonly denyRead?: readonly string[]
  /** What holding the protected paths costs on this host, as the engine reports it (tartaros on Linux without a mount namespace). */
  readonly costs?: readonly string[]
  readonly blocked: number
}

export interface Blocked {
  readonly kind: "shell" | "edit"
  readonly message: string
  readonly sessionID?: string
}
