# Memory guards

Two pieces keep an assistant session from freezing the machine. They are independent: the guard works without the watcher, and the watcher without the guard.

## Heavy-command guard (`client/guard/`)

A `PreToolUse` hook on the shell tools (`Bash` and `PowerShell`). It only reads the command the assistant is about to run and answers allow or deny. It fails open: on any internal error it says nothing and the command runs.

**Rule A, worker cap.** A command that launches `jest` or `vitest` without capping its workers is denied, and the reason carries the corrected command (`--maxWorkers=<max_workers>` added in place, pipes and redirections kept). The guard looks for the program really launched, not for a substring: it follows `cd`, environment assignments, `npx`, `pnpm exec`, and reads the `package.json` script behind `npm test` or `pnpm run <script>`. `grep jest` or `echo "npx jest"` pass.

**Rule B, one heavy command at a time.** Heavy means: test runs, builds, type checks and dependency installs that end by themselves (the full list is in `client/guard/classify.mjs`: JavaScript toolchains, `dotnet`, `msbuild`, `cargo`, `go`, `gradle`, `mvn`, `pytest`, `docker build` and a few installers). Dev servers and watch modes never count: they would hold the slot forever. When a heavy command launched by any assistant session is still alive, a new one is denied; the reason quotes the running command and since when it runs.

There is no lock file to release, because a killed or backgrounded command would never release it. Occupancy is read from the live process table: every heavy process that has a session process above it counts, once per tree. A 30-second reservation in `telemetry-state/heavy-reservations.json` keeps two sessions that start at the same instant from both passing.

**Process table per system** (`client/guard/processes.mjs`): `ps` on macOS, `/proc` read directly on Linux (slim containers have no `ps`), one `Get-CimInstance Win32_Process` call through `powershell.exe` on Windows. If the table cannot be read, rule B allows everything.

**What a session is.** A process whose executable is named exactly `claude` (or `claude.exe`), or `node` running the `@anthropic-ai/claude-code` package, with no such process above it. The match is case-sensitive on purpose: the desktop application's own process is `Claude`, and taking it for a session would merge every session it hosts into one.

**Settings**: `heavy_guard.enabled`, `heavy_guard.max_workers` (2), `heavy_guard.max_heavy` (1; 0 removes rule B). While the plugin is paused, the guard says nothing.

A test runner in watch mode is still asked to cap its workers (rule A), but never counts as a heavy command (rule B).

Every denial appends one line to `telemetry-state/guard-log.jsonl` with the rule and the program or script name, never the command line. The weekly review reads it.

## Memory watcher (`client/watcher/`)

A background process that acts only when the machine's memory is under pressure. It suspends the shell commands of the sessions that are over their memory budget, resumes them when memory is back, and stops a command that stayed suspended too long, so the session gets its hand back instead of waiting forever.

It never touches the assistant process, anything that was not started by a session's shell tool (so never an MCP server), a nested assistant process and what it carries, or itself.

### Rules

The watcher recomputes a target state at every sample. It never suspends "one more session" just because pressure stays high: suspending does not free memory, so pressure does not drop by itself.

| Pressure | What happens |
|---|---|
| normal | Nothing new is suspended. An over-budget session is logged once. After `resume_after` normal samples in a row, one suspended session is resumed, the highest priority first. |
| warn | Every over-budget session is suspended. A session under budget never is. |
| critical | The over-budget sessions, plus exactly one session under budget: the lowest priority one that has something to suspend, never the highest priority one. |

- A session that leaves the target state while pressure is warn or critical is resumed at once.
- Suspended time accumulates per shell (pid and start time) across resume and suspend cycles. At `stop_after_min` minutes, under pressure, the command is stopped: the stop notice is written first, then terminate and continue are sent, children before the shell; whatever is left a few seconds later is force-killed. Under normal pressure nothing is stopped: the session is resumed instead.
- Before any signal, the pid must still be the same process: same start time for every signal, and the same command line as well before a resume or a terminate. Suspended pids are written to the state file before the suspend signal, so a crash never leaves an unknown process frozen: the next start resumes them.
- On exit, everything is resumed. The watcher exits by itself when the plugin is paused, when it is turned off, or when no session has been seen for a while.

The session whose command was stopped is told once, through the guard's hook: which command, why, that it is not a defect of its code, and how to relaunch.

### Per system

| | macOS | Linux | Windows |
|---|---|---|---|
| Pressure | `kern.memorystatus_vm_pressure_level` | `MemAvailable / MemTotal`, and `/proc/pressure/memory` when present | `os.freemem() / os.totalmem()` |
| Footprint | `top -l 1 -stats pid,mem` (physical footprint, compressed memory included) | `Pss + SwapPss` from `smaps_rollup` | private memory from `Get-Process` |
| What can be suspended | the shell tool's shells and their children | the same | heavy commands only |
| Suspend | `SIGSTOP` / `SIGCONT` | `SIGSTOP` / `SIGCONT` | not available: the bounded stop is the only effect |
| Stop | `SIGTERM`, then `SIGKILL` | `SIGTERM`, then `SIGKILL` | `taskkill /T /F`, which takes the whole tree below the command, with no exception |
| Default | on | off | off |

On macOS the footprint comes from `top`, not from the resident set size: a suspended build can show a few megabytes resident for several gigabytes of real, compressed footprint.

### Why it is off by default outside macOS

A component that stops processes is only on where it has been run for real. `PROVEN_PLATFORMS` in `client/watcher/launch.mjs` lists those systems. Elsewhere it runs only when the person sets `memory_watcher.enabled` to `true`.

### How it starts

The session-start hook calls `ensureWatcher()`: when the watcher is wanted and no live instance holds `telemetry-state/watcher.lock`, it starts `client/watcher/daemon.mjs run` detached. No service, no scheduled task, no login item.

### Trying it safely

```
node client/watcher/daemon.mjs status            # live read, writes nothing
node client/watcher/daemon.mjs once --dry-run    # one sample, actions printed, no signal
```

A scoped trial restricts the watcher to chosen session processes, and only then accepts forced values:

```
node client/watcher/daemon.mjs run --scope-pid <session pid> --force-pressure warn --budget-gb 0.01 --stop-after-min 0.3
```

Without `--scope-pid`, any forced value is refused. That is deliberate: forcing pressure or a tiny budget on every session of a machine would suspend real work. A scoped run keeps its own lock and state (`watcher-trial.lock`, `watcher-trial-state.json`), so it never collides with the regular watcher.

When `TELEMETRY_BRAIN_KIT_HOME` is set (tests and trials), the session-start hook never starts the watcher, and `run` and `once` only accept `--dry-run` or a scoped run.

### What has been tried for real

On macOS, with a real session of the assistant running a long shell command, the watcher scoped to that session, pressure and budget forced: the shell and its child were suspended (process state `T`), stopped once the bound was reached, the command failed, and the session received the notice through the hook and passed it on. The pressure reading and the hook-started detached launch are covered by unit tests and by `status`, not by that trial.

On Linux, the adapter has been run in a container against stand-in processes (see the pull request). No real session of the assistant has been watched on Linux or on Windows, which is why the watcher is off by default there.

### Files

All under `~/.brain-kit/telemetry-state/`: `watcher.lock`, `watcher-state.json` (rewritten at each sample), `watcher.log`, `watcher-stops.json` (notices not yet read by their session), `watcher-peaks.json` (highest footprint per working folder and day, used by the cards).

### Settings

`memory_watcher.enabled` (`"auto"`, `true`, `false`), `budget_gb` (5), `interval_s` (10), `resume_after` (6), `stop_after_min` (5; 0 never stops), `priorities` (substrings of working folders, most important first).
