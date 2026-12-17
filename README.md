# Perga

**Chat drifts. Reports stay.**

A local-first, **report-centric** workspace for multi-day AI work. Keep conversations in the side pane while agents maintain a live, versioned, selectable report in the center — backed by zero-token live computation, real isolated workspaces, and the local CLIs you already use.

[Homepage & 19s Walkthrough](https://keanji-x.github.io/perga/) · [Essays](https://keanji-x.github.io/perga/essays/) · [Quickstart](#quickstart) · [Optional Protocols](#optional-protocols) · [Documentation](#documentation) · [Releases](https://github.com/keanji-x/perga/releases) · [Discord](https://discord.gg/WfBzhQenQb)

![Perga desktop workspace and mobile PWA Focus inbox: living report with structured widgets, side-pane Primary steering, and synced mobile triage feed](docs/assets/hero.png)

*Desktop workspace (living report with structured widgets and side-pane `Primary` steering) alongside the mobile PWA `Focus` inbox (`Needs repair`, unread replies, and running tracks) synced to the same local SQLite workspace.*

## Why Report-Centric?

- **Chat threads and terminal grids** work for a 20-minute PR, then bury you in scrolled tool calls by day two.
- **Shared `SPEC.md` files** bloat for humans and turn into unverifiable checkboxes for models.
- **Perga separates process from truth.** Every multi-day goal gets its own **Track**: conversations stay in the margin while the center holds a bounded **Living Report** combining verified facts, live computation, and editable prose across days and context resets.

## How It Works

- **Living reports, zero boilerplate.** Start any Track with a single sentence—no upfront template required. Agents author clean Markdown alongside inline editorial widgets (`builtin:metrics`, `builtin:scale`, `builtin:table`, `builtin:list`), every block keeps full revision history, and you can open fresh side conversations around the same report without polluting the working agent's context.
- **Select to steer (`PergaRef`).** Highlight any passage in a living report or workspace file to comment inline and send structured references straight back to the conversation—like editorial review instead of re-explaining context in chat.
- **Zero-token live data & `compute(data)`.** Declarative `flow.json` watches (`prChecks`, `cron`/`at`, or shell commands) write fresh JSON facts into `tracks.data` at zero LLM token cost. A sandboxed ES2022 `compute(data)` function derives metrics and updates `perga://val/...` bindings across prose, Markdown tables, and widgets automatically—waking the agent only when state changes or needs attention.
- **Built to run for weeks on your machine.** Drives the local CLIs you already use (**Claude Code, Codex, Antigravity, OpenCode, DeepSeek Harness, Kimi, Qwen, Devin, Factory, Grok, CodeBuddy, Qoder**, and more) inside isolated workspaces (Git worktrees, Jujutsu `jj`, Linux OverlayFS shared build caches, or remote SSH). Enforces read-only cross-model reviews, governs cross-CLI Markdown memory via a dedicated Memory Planner (ETag locking + byte budgets), and syncs to a mobile PWA `Focus` inbox over LAN or Tailscale. Everything stays in one local SQLite database—zero cloud backend, zero telemetry.

## Quickstart

### Prerequisites

- **No .NET runtime required** — release archives are self-contained packages for **macOS Apple Silicon (`arm64`)** and **Linux `x64`** (including Windows WSL2), bundling the Host, native Rust terminal bridge (`perga-term-bridge`), multi-backend OAR agent bridge, and web interface.
- **Node.js 24 or later** for the bundled OAR agent bridge.
- **At least one local provider CLI** you already use, such as `claude`, `codex`, `agy`, `opencode`, `dsh`, `kimi`, `qwen`, `devin`, or `grok`.

<details>
<summary>Provider CLI notes (Antigravity standalone CLI, DeepSeek Harness)</summary>

<br>

- **Antigravity (`agy`)**: Install the standalone CLI `>= 1.5.0` via `curl -fsSL https://antigravity.google/cli/install.sh | bash` (not just the IDE app).
- **DeepSeek Harness (`dsh`)**: Install `dsh` `0.2.1-rc.5` or later and configure its model credentials on the Perga Host. Perga discovers `dsh` on the local `PATH` and marks it available when DSH reports an enabled model. Set `Perga:ProviderExecutables:dsh` to use a different executable path. DSH sessions use OAR's full-access default and run with the execution account's filesystem permissions. Perga disables DSH's optional session event-log upload when opening or resuming a session. If DSH is your default provider, choose a different default in **Settings › Planners** before downgrading to a build that supports planner settings but predates built-in DSH discovery.

</details>

### Additional AGY and Codex accounts

Sign in on the execution machine as the user running the CLI. For example, use `agy acp --gemini-dir .gemini-agy-b --login` or create a private Codex directory and run `CODEX_HOME=/home/me/.codex-work codex login`. Skip login for an existing profile.

Add the profiles you use to the Host configuration and restart the Host. For SSH, set `ProviderAccounts` on the corresponding execution target and use directories on that target.

```json
{
  "Perga": {
    "ProviderAccounts": {
      "agy@b": ".gemini-agy-b",
      "codex@work": "/home/me/.codex-work"
    }
  }
}
```

AGY takes one directory name under the execution user's home. Codex takes an absolute path and reads its configuration from that directory. Account names use letters, digits, underscores and hyphens and are normalized to lowercase. Choose the account in the model picker, then select a model or Default. Existing sessions keep their original provider. To switch accounts, start a new session.

The provider IDs for these profiles are `acp:antigravity@b` and `codex@work`. Keep each ID bound to the same login for the lifetime of its sessions. Removing a profile prevents its sessions from launching until the configuration is restored. All profiles on a target run under the same OS user and are available to callers allowed to choose its providers.

### Install and launch

```sh
curl -fsSL https://keanji-x.github.io/perga/install.sh | bash
perga
```

The installer verifies the archive's SHA-256 checksum, installs to `~/.local/share/perga-app`, and writes the `perga` launcher to `~/.local/bin`. Set `PERGA_VERSION=v0.1.6` to pin a release, or `PERGA_INSTALL_DIR`, `PERGA_BIN_DIR`, `PERGA_DATA_DIR`, and `PERGA_DB_PATH` to choose locations.

`perga` starts in the background and opens your browser directly into your local workspace on macOS and Linux desktops — no username or password required on `127.0.0.1` (secured by a local `0600` launch token exchanged for an `HttpOnly` cookie). If the browser doesn't open automatically, run `perga open` or visit the address printed by `perga` (default `http://127.0.0.1:4041/`).

When you want password protection for LAN, Tailscale, or mobile PWA access, set up your local owner account anytime from the bottom-left user menu (**Settings › Account**), start with `perga --require-auth` for the first-run Web setup page, or run `perga auth init-owner --username owner` (add `--password-stdin` for scripts or headless servers).

The web app is installable as a PWA, and the Host starts the bundled native terminal bridge automatically when needed.

### Daily commands

```sh
# Background lifecycle
perga status             # show the running instance, URL, PID, and paths
perga logs -f            # follow the background log
perga stop               # stop the background instance
perga restart            # restart with the same Host arguments
perga open               # open the running instance in your browser
perga --foreground       # run in this terminal (also perga serve)
perga --no-open          # start without opening a browser

# Upgrade, diagnostics, and uninstall
perga version            # installed version, install and data directories
perga doctor             # package files, Node.js 24+, database, and provider CLIs
perga doctor --deep      # probe provider CLI versions, sign-in status, and models
perga upgrade            # latest release; or `perga upgrade v0.1.6` (also in Settings › About)
perga uninstall          # remove the package and launcher; data in PERGA_DATA_DIR is kept
```

Upgrades keep the data directory and database path recorded by the launcher and restart a running background instance with its saved Host arguments.

<details>
<summary>Manual archive install &amp; LAN/Tailscale HTTP options</summary>

<br>

Download the archive and matching `.sha256` file from the same [GitHub Release](https://github.com/keanji-x/perga/releases) (or a CI workflow artifact).

**Linux x64** (`uname -sm` prints `Linux x86_64`)

```sh
sha256sum -c perga-linux-x64.tar.gz.sha256 && tar -xzf perga-linux-x64.tar.gz
```

**macOS on Apple Silicon** (`uname -sm` prints `Darwin arm64`)

```sh
shasum -a 256 -c perga-darwin-arm64.tar.gz.sha256 && tar -xzf perga-darwin-arm64.tar.gz
```

Enter the extracted directory, create the owner account on first use (or omit `auth init-owner` for local loopback launch-token mode), and launch the self-contained Host directly:

```sh
cd perga
export PERGA_DATA_DIR="${PERGA_DATA_DIR:-$HOME/.local/share/perga}"
./Perga.Host auth init-owner --username owner --allow-migrate
./Perga.Host --urls http://127.0.0.1:4041
```

Use the same `PERGA_DATA_DIR` on subsequent starts and upgrades to preserve your owner account, tracks, and memory.

By default, Perga allows cleartext HTTP only on direct loopback connections (`http://localhost` / `http://127.0.0.1`) and requires HTTPS for LAN or proxied access. On a trusted private network where you want plain HTTP access (for example `--urls http://0.0.0.0:4041`), opt in explicitly with `PERGA_AUTH_ALLOW_INSECURE_HTTP=true` (or `--Perga:AuthAllowInsecureHttp=true`, keeping `AuthCookieSecurePolicy=Auto`). Owner login, origin/host guards, and HTTPS-or-loopback management bearer checks remain active.

</details>

<details>
<summary>Build from source</summary>

<br>

Start in the repository root on the target machine with the .NET 11 SDK, Node.js 24 or later, npm, rustup, and a native C linker installed. On macOS, Xcode Command Line Tools supply the linker.

```sh
(cd tools/perga-oar-bridge && npm ci && npm run build)
(cd fe && npm ci && npm run build)
case "$(uname -sm)" in
  "Linux x86_64") target=x86_64-unknown-linux-musl; rid=linux-x64 ;;
  "Darwin arm64") target=aarch64-apple-darwin; rid=osx-arm64 ;;
  *) echo "Unsupported platform" >&2; exit 1 ;;
esac
rustup target add "$target"
(cd tools/perga-term-bridge && cargo build --locked --release --target "$target")
out=$(mktemp -d)
bash tools/publish-host.sh "$out/perga" "tools/perga-term-bridge/target/$target/release/perga-term-bridge" "$rid"
cp -R fe/web/dist "$out/perga/web"
cd "$out/perga"
```

You are now in the self-contained package directory. Set `PERGA_DATA_DIR`, create the owner account on first use (optional for local loopback), and start the Host:

```sh
export PERGA_DATA_DIR="${PERGA_DATA_DIR:-$HOME/.local/share/perga}"
./Perga.Host auth init-owner --username owner --allow-migrate
./Perga.Host --urls http://127.0.0.1:4041
```

</details>

<details>
<summary>Platform &amp; runtime differences (macOS, Linux, SSH, systemd)</summary>

<br>

| Feature | Platform behavior |
| --- | --- |
| Track workspaces | The OverlayFS driver shares prewarmed snapshots on a Linux Host with the mount helper. On macOS, the workspace picker offers Git worktrees, Jujutsu workspaces, directory copies, or direct access according to the source and installed tools. |
| Local terminals | A new terminal defaults to the execution account's configured shell. macOS uses its native pseudo-terminal (PTY). The optional `Perga__EnableTerminalLinuxUnshare` setting uses Linux user and PID namespaces when available and defaults to off. |
| Terminals over SSH | A new terminal defaults to the remote account's configured shell. Perga can copy its bridge automatically between Linux machines with matching x86-64 or arm64 CPUs. With a macOS Host, install a bridge built for the target on its `PATH`, or set the target's `TerminalBridgeExecutablePath` to that executable. |
| Agent environment | On Linux and macOS, Agents inherit the execution account's interactive shell environment in the Agent's actual workspace directory. This includes project hooks such as direnv when configured in the shell. Provider probes capture the shell environment in the execution account's home directory. The OAR bridge uses its own Node environment. If shell initialization or the terminal bridge is unavailable, the Agent starts with the existing environment. SSH targets use the remote account and need a compatible terminal bridge. |
| Workspace files | Linux can read an opened file's path and list an opened directory through `/proc/self/fd`. macOS checks local files with `fgetattrlist` and lists directories by their resolved path. Over SSH, the extra check on an opened file depends on the **target** exposing `/proc/self/fd`. |
| Remote command cancellation | On an SSH target with the `setsid` utility, Perga starts remote shell commands and agent subprocesses in their own process group. Without it, cancellation can stop the tracked process while leaving its children running. |

Separately installed terminal bridges keep using Bash as the default until they are upgraded to a version that supports account shell selection.

When a **Mac is the SSH target**, its stock `chmod` rejects the argument order used by Perga's remote shell and agent launchers. A job can fail before its command starts. For a statically configured Mac target, set `WorkspacesRoot` to a directory under the remote user's home. Targets added through the API already discover the remote home. If Homebrew's Node is outside the SSH session's `PATH`, set the target's `OarNodeExecutablePath`.

For Agent environment capture, Perga starts Bash on Linux as an interactive non-login shell, including on SSH targets. Bash reads `~/.bashrc` in this mode. If Agent settings live in `~/.bash_profile` or `~/.profile`, make them available from `~/.bashrc` as well. On macOS and with other Linux shells such as zsh or fish, Perga starts an interactive login shell.

On macOS, use the physical path for workspaces under the system temporary directory. File and template lookups can fail when `/var/` and `/private/var/` refer to the same workspace. Run migrations against the same database one at a time to avoid a file-sharing error.

For Linux-specific systemd user-unit deployment and hot upgrades, see [managed installation](docs/design/install-and-upgrade.md) and [OverlayFS prerequisites](docs/track-overlayfs.md).

</details>

## Optional Protocols

You don't need a template to use Perga—plain Tracks already support inline editorial widgets, live variables, `compute(data)`, and declarative flows. When recurring rules, schemas, or review gates emerge (in software engineering or beyond), attach a lightweight built-in protocol (27–40 lines) or ask the agent to author one:

- [`agents-delivery`](templates/agents-delivery) — Zero-schema engineering delivery: `builtin:flow` orchestration, enforced read-write verification gates, and enforced read-only cross-model review routing.
- [`okr-loop`](templates/okr-loop) — Stable Objective, four-column KR ledger (`builtin:table`) with kernel-stamped updates, daily `cron` metric collection, enforced triage routing, and `builtin:flow` tracking.
- [`equity-research`](templates/equity-research) — Frameless valuation range axis, event expectation timeline (`builtin:list`), evergreen thesis notes, weekly `cron` valuation refresh, on-demand `at` event checks, and enforced cross-model review routing.
- [`memory`](src/Perga.Kernel/Templates/Memory) — Dedicated Memory Planner track layout for managing pinned rules, topic index entries, and maintenance flows across an Area or Global scope.

## Documentation

### Product & Essays
- [Stop Scrolling Chat Logs: Why I Built a Report-Centric Agent Harness](docs/essays/03-why-report-centric.md) ([web](https://keanji-x.github.io/perga/essays/why-report-centric.html)) — Why the human–AI medium must be bounded, why specs drift, and Perga's report primitives
- [Why I Rewrote a 966k-Line AI-Built Rust Codebase in C#](docs/essays/01-rust-to-csharp-deleting-ai-slop.md) ([web](https://keanji-x.github.io/perga/essays/rust-to-csharp.html)) — Reversibility, parallel worktree build tax, and three workflow rules for AI-assisted coding
- [Vision and Fundamental Tensions (EN)](docs/product/vision.en.md) ([中文](docs/product/vision.md)) — Core premise, four orthogonal tensions, AI vs. human organizational asymmetries, and long-term vision
- [Product Design and Prioritized Pain Points](docs/product/design.md) — Concrete `P0`–`P3` pain points, minimal solutions, deliberate trade-offs, and paradigm comparison
- [Scenario Overview](docs/product/scenarios/README.md) & [Software Development Scenarios](docs/product/scenarios/software-development.md) — Progressive workflows from ad-hoc tracks to multi-worker protocols

### Architecture, Evals & Operations
- [Architecture Reference](DESIGN.md) — 18-project .NET topology, dependency matrix, core modules, and contracts
- [Live Report Variables & Compute](docs/design/live-report-variables-and-compute.md) — Zero-token Flow data routing, sandboxed Jint `compute(data)`, and `perga://val` declarative bindings
- [Unified Track Flow Architecture](docs/design/unified-track-flow-architecture.md) — Declarative `flow.json` engine and read-only `builtin:flow` projection
- [Template Architecture](docs/design/template-architecture.md) — Composable template layers, report widgets, and schema-validated data
- [Behavioral A/B Evals](evals/README.md) — Standalone, zero-dependency evaluation harness with offline 0-token `trace.json` replay
- [Linux OverlayFS Workspaces](docs/track-overlayfs.md) — Prewarmed build cache sharing and namespace mount setup
- [Self-Hosted Installation & Hot Upgrades](docs/design/install-and-upgrade.md) — Dual systemd user services and zero-downtime upgrades
- [Contributing Guide](CONTRIBUTING.md) — Development setup, review tiers, and PR checklist

<details>
<summary>CI and Releases (maintainers)</summary>

<br>

Pushes to `main`, pull requests targeting `main`, and manual runs of **CI and release** run the .NET, Rust, OAR, and frontend checks. Chromium tests run in a separate advisory job. Linux `x64` uses the tested static musl terminal bridge and verifies the self-contained package without an external .NET runtime installed. The macOS `arm64` runner builds and tests its native self-contained package and bridge.

Actions uploads `perga-linux-x64` and `perga-darwin-arm64`, each stamped with a `VERSION` file. Pushing a `vX.Y.Z` tag (for example `v0.1.6`) publishes both verified self-contained archives, their SHA-256 checksums, and `install.sh` to GitHub Releases, with install, pin, and upgrade commands at the top of the notes. A `vX.Y.Z-*` tag (for example `v0.2.0-rc.1`) publishes a prerelease, which `latest` installs skip.

Maintainers cut a release from `main` with `tools/release.sh`. It checks the tag, a clean tree, `HEAD == origin/main`, that the tag is new locally and on `origin`, and that CI passed for `HEAD`. It is a dry run unless you pass `--push`:

```sh
bash tools/release.sh v0.1.6          # checks only
bash tools/release.sh v0.1.6 --push   # create and push the annotated tag
```

</details>

## License

Licensed under the [Apache License 2.0](LICENSE).
