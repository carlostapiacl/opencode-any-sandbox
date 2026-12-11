# opencode-any-sandbox

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![OpenCode V2](https://img.shields.io/badge/OpenCode-V2%20%E2%89%A5%202.2.6-black)](https://opencode.ai)
[![Engines](https://img.shields.io/badge/engines-tartaros%20%7C%20srt-6B7BFF)](#engines)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux-lightgrey)](#engines)
[![Tests](https://img.shields.io/badge/tests-39%2F39%20on%20macOS-brightgreen)](https://github.com/carlostapiacl/opencode-any-sandbox/blob/main/evidence/README.md)

An [OpenCode](https://opencode.ai) plugin that runs the agent's shell commands inside the sandbox you choose:
[tartaros](https://github.com/carlostapiacl/tartaros) or Anthropic's
[sandbox-runtime](https://github.com/anthropic-experimental/sandbox-runtime) (`srt`). Both use the OS itself, with no
container or VM. It is a community plugin, not part of OpenCode.

```mermaid
flowchart LR
  A[agent] -->|shell tool| H[shell.create.before]
  H --> L[launcher]
  L --> E{engine}
  E -->|tartaros run| S[real shell, confined]
  E -->|srt| S
  A -->|write / edit / patch| P[permission.evaluate]
  P -->|protected path| D[denied]
```

## Install

```jsonc
// ~/.config/opencode/opencode.jsonc
{ "plugins": ["opencode-any-sandbox"] }
```

Then install the engine: `npm i -g @carlostapiacl/tartaros` (the default; 0.1.0-alpha.30 or later) or
`npm i -g @anthropic-ai/sandbox-runtime`.

## What a command can and cannot do

- It writes to the project and to a private `$TMPDIR`, and nowhere else. The project is the checkout's root, also for a
  session whose directory is a subdirectory of it.
- It cannot touch `.opencode`, `.claude`, `.agents`, `.codex`, `opencode.json(c)`, `.git/hooks` or `.git/config`, at
  the project's root or in any subdirectory of it, so it cannot plant a skill, a plugin or a git hook that runs later
  outside the sandbox. The `write`, `edit` and `patch` tools are denied the same names, also through a symlink or another
  letter case. `cd` and `opencode.session.move` cannot enter them, and in a session that is already inside one, commands
  are blocked.
- It cannot read `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker/config.json`, `~/.netrc`, `~/.npmrc`,
  `~/.pypirc`, `~/.config/gh`, `~/.config/gcloud`, `~/.azure` or OpenCode's own data and config (`denyRead` replaces
  this list, `extraDenyRead` adds to it).
- It has no network, unless you list domains.

## In the TUI

The prompt bar shows the engine and the network. `/sandbox` (also in `ctrl+p`) lists what the shell can write, read
and reach. When the plugin refuses a file edit, a `cd` or a command, a toast says so; what the engine denies inside a
running command shows in that command's output. Here the agent is asked to plant a skill with the `write` tool:

![OpenCode with the plugin: the prompt bar shows "sandbox: tartaros · no network", /sandbox opens the status dialog, and a write to .claude/skills is blocked with a toast](https://raw.githubusercontent.com/carlostapiacl/opencode-any-sandbox/main/docs/demo.gif)

Before the first command, the plugin runs one through the engine that tries to write each protected path at the
project's root and at each level up to the session's directory, and undoes what it made. If any write goes through, or
the sandbox cannot start, commands are blocked, the bar turns red and the shell tool says why. Install the engine or
fix the config and the next command picks it up, without restarting OpenCode. Measurements and tests:
[evidence](https://github.com/carlostapiacl/opencode-any-sandbox/blob/main/evidence/README.md).

## Config

Optional, in `~/.config/opencode-any-sandbox/config.json` only. A repository cannot turn the sandbox off or widen it.

```json
{
  "engine": "srt",
  "write": ["~/.cache/go-build"],
  "extraDenyRead": ["~/work/secrets"],
  "allowDomains": ["registry.npmjs.org", "github.com"]
}
```

| key | default | what it does |
|---|---|---|
| `engine` | `"tartaros"` | `"tartaros"` or `"srt"` |
| `mode` | `"enforce"` | `"permissive"` runs commands unconfined, and tells the model, when the engine fails |
| `bin` | found on `PATH` | absolute path to the engine |
| `write` | `[]` | extra writable directories |
| `extraDenyRead` | `[]` | added to the default deny list (`denyRead` replaces it) |
| `denyWrite` | `[]` | extra paths inside a writable directory |
| `allowDomains` | `[]` | domains the commands can reach |
| `network` | `"none"` | `"all"` opens the network (tartaros only) |
| `engineArgs` | `[]` | passed to the engine before the command |

Plain JSON, no comments. An unknown key or a bad value blocks every command, with the file and the reason.

## Engines

| | tartaros | srt |
|---|---|---|
| macOS | Seatbelt | Seatbelt |
| Linux | Landlock and seccomp, nothing else to install | bubblewrap; needs `bwrap`, `rg` and `socat` |
| network | none, a domain allowlist, or all | none or a domain allowlist |
| environment | scrubbed to a safe allowlist | passed through |
| version | 0.1.0-alpha.30 or later | tested with 0.0.83 |

Windows is next. Today commands are blocked there.

## Limits

- Only the shell tool is confined. MCP servers, formatters, LSPs and your own terminal run as before.
- A plugin that rewrites the same shell invocation after this one could undo it.
- The names in subdirectories are protected with glob patterns (`<project>/**/.opencode` and `<project>/**/.opencode/**`,
  and the same for each name). tartaros applies a pattern given to `--write-deny` from 0.1.0-alpha.30;
  earlier versions took it as a literal path and protected nothing with it, so the plugin asks tartaros (`tartaros why`)
  before starting and, with one that does not apply it, blocks commands in `enforce` (and runs them unconfined, saying
  so, in `permissive`). On Linux tartaros holds a new match of such a pattern where its own trust-handoff set holds the
  name, which covers `.opencode`, `.agents`, `.codex`, `opencode.json(c)`, `.git/hooks`, `.git/config` and what Claude
  Code loads from `.claude` (`settings*.json`, `commands`, `agents`, `skills`, `hooks`); another new file in a nested
  `.claude` is writable there. srt applies the patterns on macOS. **On Linux srt protects the names only at the project's
  root and at each level up to the session's directory**: in any other subdirectory (`pkg/.opencode/agents`) a command can
  write them, measured with srt 0.0.83 and bubblewrap on 2026-12-02. Use tartaros on Linux for that.
- A project or `write` directory whose path holds a glob character (`* ? [ ] { }`) cannot be written as a pattern: the
  sandbox does not start there.
- On Linux without user namespaces (Ubuntu 23.10+ as a normal user), tartaros holds the protected paths without a
  read-only bind, and then nothing new can be created directly in the project's root or in `.git`. From 0.1.0-alpha.33
  it says so in `explain --json`, and the plugin shows it in `/sandbox` and tells the model. `sudo tartaros setup
  apparmor` lifts it.
- OpenCode's experimental remote machines are not supported yet.

## How it works

`shell.create.before` swaps the shell for a small launcher named like the real one, so OpenCode keeps passing the
arguments that shell expects. The launcher runs `tartaros run <policy> -- <shell> <args>` or
`srt --settings <file> -- <shell> <args>`. The launcher and the srt settings live in a private directory outside every
writable root. Swapping the shell instead of the command comes from
[opencode-sandbox](https://github.com/isanchez31/opencode-sandbox-plugin).

```sh
npm install && npm test   # runs every case through the engines found on PATH
```

Apache-2.0.
