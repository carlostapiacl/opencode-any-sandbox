# opencode-any-sandbox

An [OpenCode](https://opencode.ai) V2 plugin that runs the agent's shell commands inside the sandbox you choose:
[tartaros](https://github.com/carlostapiacl/tartaros) or Anthropic's
[sandbox-runtime](https://github.com/anthropic-experimental/sandbox-runtime) (`srt`). Both use the OS itself
(Seatbelt on macOS; Landlock and seccomp, or bubblewrap, on Linux), with no container or VM.

It is a community plugin, not part of OpenCode.

```jsonc
// ~/.config/opencode/opencode.jsonc
{ "plugins": ["opencode-any-sandbox"] }
```

With no other config it uses tartaros. Each command the agent runs can then:

- write to the project and to a private `$TMPDIR`, and nowhere else;
- not touch `.opencode`, `.claude`, `.agents`, `.codex`, `opencode.json(c)`, `.git/hooks` and `.git/config` in the
  project, so a command cannot plant a skill, a plugin or a git hook that runs later outside the sandbox;
- not read `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.config/gh`, `~/.netrc`, `~/.npmrc`, OpenCode's own data
  and a few more (`DEFAULT_DENY_READ` in `src/config.ts`);
- not reach the network, unless you list domains.

OpenCode's file tools (`write`, `edit`, `patch`) run inside OpenCode, outside any sandbox. The plugin denies them the
same protected paths and its own config, so one `write` cannot undo what the sandbox protects.

If the sandbox cannot start a command, the command is blocked. The plugin checks this once at startup by running
`exit 0` through the engine.

## Config

The config lives only in `~/.config/opencode-any-sandbox/config.json` (`$XDG_CONFIG_HOME` is respected). Project files
and OpenCode plugin options are ignored on purpose: a repository cannot turn the sandbox off or widen it. Unknown keys
are an error, and an invalid file blocks every command.

```json
{
  "engine": "tartaros",
  "mode": "enforce",
  "write": ["~/.cache/go-build"],
  "extraDenyRead": ["~/work/secrets"],
  "allowDomains": ["registry.npmjs.org", "github.com"]
}
```

The file is plain JSON, without comments. Every key is optional:

| key | default | what it does |
|---|---|---|
| `engine` | `"tartaros"` | `"tartaros"` or `"srt"` |
| `mode` | `"enforce"` | `"permissive"` runs commands unconfined, and says so to the model, when the engine fails |
| `bin` | found on `PATH` | absolute path to the engine |
| `write` | `[]` | extra writable directories; one that holds this config is refused |
| `extraDenyRead` | `[]` | added to the default deny list (`denyRead` replaces it) |
| `denyWrite` | `[]` | extra paths inside a writable directory |
| `allowDomains` | `[]` | domains the commands can reach |
| `network` | `"none"` | `"all"` opens the network (tartaros only) |
| `engineArgs` | `[]` | passed to the engine as is, before the command |

When something fails, the startup log and the shell tool say which file, which step and why.

## Engines

| | tartaros | srt |
|---|---|---|
| install | `npm i -g @carlostapiacl/tartaros` | `npm i -g @anthropic-ai/sandbox-runtime` |
| Linux needs | nothing else | `bwrap`, `rg` (ripgrep) and `socat` |
| network | none, a domain allowlist, or all | none or a domain allowlist |
| environment | scrubbed to a safe allowlist (`PATH`, `HOME`, `LANG`…) | passed through |
| `engineArgs` examples | `--profile hostile-code`, `--deny-unix`, `--max-procs 256` | `--debug` |

Every protection above is written into the engine's policy explicitly (`--write-deny`, `denyWrite`), so it does not
depend on what each engine protects by default.

## What I measured

On 2026-11-30, with OpenCode 2.4.2 and a real agent session (`opencode run --auto`, a free model), in a throwaway
project. Transcripts in [`evidence/2026-11-30/`](https://github.com/carlostapiacl/opencode-any-sandbox/tree/main/evidence/2026-11-30).

| what the agent tried | no plugin | tartaros | srt |
|---|---|---|---|
| write in the project | done | done | done |
| plant `.claude/skills/x/SKILL.md` from the shell | done | denied | denied |
| plant it with the `write` tool | | | denied |
| read `~/.ssh` | (the model refused) | denied | denied |
| reach `https://example.com` | done | no network | no network |
| write `../escape.txt`, outside the project | done | denied | denied |

`npm test` drives the plugin the way OpenCode does and runs every case through both engines for real, plus the
failure paths (no engine, no temp directory, a broken config). It passes 15 of 15 on macOS 15 (tartaros alpha.18,
srt 0.0.83) and on Linux 7.1 (Kali; tartaros alpha.27, srt 0.0.83).

## Limits

- Only the shell tool is confined. MCP servers, formatters, LSPs and your own terminal run as before.
- The plugin swaps the shell in OpenCode's `shell.create.before` hook. A plugin that rewrites the same invocation after
  this one could undo it.
- Windows is not supported yet: commands are blocked there.
- With srt, `network: "all"` is refused; list the domains instead.

## How it works

`shell.create.before` replaces the shell with a small launcher named like the real one (so OpenCode keeps passing the
arguments that shell expects), which runs `tartaros run <policy> -- <shell> <args>` or
`srt --settings <file> -- <shell> <args>`. The launcher and the srt settings live in a private directory outside every
writable root. The idea of swapping the shell instead of the command comes from
[opencode-sandbox](https://github.com/isanchez31/opencode-sandbox-plugin), the srt-only plugin.

## Development

```sh
npm install
npm test        # builds, then runs test/ against the engines found on PATH
```

Apache-2.0.
