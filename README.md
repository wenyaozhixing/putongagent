<div align="center">
  <img src="docs/assets/logo.svg" alt="PutongAgent" width="120" height="120">

  # PutongAgent

  **A self-hosted multi-agent platform. Build your own team of AI agents — each with its own role, tools and memory — and let them talk to each other, split the work, and ship.**

  [![CI](https://github.com/wenyaozhixing/putongagent/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/wenyaozhixing/putongagent/actions/workflows/ci.yml)
  [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
  [![Node](https://img.shields.io/badge/node-%E2%89%A522.19-brightgreen.svg)](https://nodejs.org)
  [![Platform](https://img.shields.io/badge/platform-linux%20%7C%20macOS%20%7C%20Windows-lightgrey.svg)](#ports-and-processes)
  [![Download](https://img.shields.io/github/v/release/wenyaozhixing/putongagent?label=download&color=blue)](https://github.com/wenyaozhixing/putongagent/releases/latest)
  [![Website](https://img.shields.io/badge/website-putongagent.com-orange.svg)](https://www.putongagent.com/)

  [English](README.md) · [简体中文](README.zh-CN.md)

</div>

---

## What it is

PutongAgent is a **multi-agent platform** you run on your own machine. You don't get one assistant —
you build a **team**: a planner that breaks the goal down, a coder that writes it, a reviewer that
challenges it, an operator that ships it. As many agents as the job needs, each doing what it is
best at.

Every agent is a **full, independent worker** — its own role and rules, its own skills, its own
long-term memory, its own Git history. Not a prompt variant of one shared bot.

**Agents talk to each other.** Any agent can hand a task to another agent, wait for the answer, and
keep the conversation going; a coordinator can fan work out to several agents at once, let them run
in parallel, and collect the results. Agents can be grouped into teams, scheduled to work on their
own timetable, and given jobs that outlive a single chat.

**Agents evolve.** When an agent lacks a capability it improves by editing its own files — no
retraining, no database migration. Every change lands in Git, so you can read the diff, review it,
or roll it back.

And it stays **yours**: it binds to localhost, keeps everything as plain files in a directory you
can read, copy and delete, and never phones home.

```text
                    ┌───────────────┐
                    │  coordinator  │  breaks the goal down
                    └───────┬───────┘
              ┌─────────────┼─────────────┐
              ▼             ▼             ▼
        ┌──────────┐  ┌──────────┐  ┌──────────┐
        │  coder   │  │ reviewer │  │ operator │
        └──────────┘  └──────────┘  └──────────┘
         each: agent.md · skills/ · knowledge/ · memory/ · git
```

**What an agent actually is**: a folder. `agent.md` defines who it is, `skills/` what it can do,
`knowledge/` what it knows, `workflows/` how it gets things done, `memory/` what it remembers.
There is no database and no separate service behind it — which is why you can copy an agent, diff
an agent, fork an agent, and roll one back.

**Who it's for**: people who want to run their own agent team locally — auditable, version-controlled,
no vendor in the middle. **Who it's not for**: teams looking for a hosted SaaS. This is a self-hosted
web app.

[Website](https://www.putongagent.com/) · [Download](https://github.com/wenyaozhixing/putongagent/releases/latest) · [Docs](https://www.putongagent.com/docs/) · [Marketplace](https://www.putongagent.com/market/) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## Quick start

Requires **Node.js ≥ 22.19**. On Windows you also need
[Git for Windows](https://git-scm.com/download/win) — the platform uses `bash`.

No toolchain? Grab a prebuilt installer for Windows, macOS or Linux from the
**[Releases page](https://github.com/wenyaozhixing/putongagent/releases/latest)** (GitHub-hosted, verified
against `SHA256SUMS.txt`). The steps below are for running from source.

```bash
git clone https://github.com/wenyaozhixing/putongagent.git && cd putongagent

# 1. Install dependencies. The root and common/ui are two separate packages — both are required.
npm install --include=dev
npm --prefix common/ui install --include=dev

# 2. Build the server and the UI
npm run build

# 3. Start it, then open http://127.0.0.1:8091
npm run serve
```

On first launch you'll be asked to accept the license terms. After that, three things to do:

1. **Add a model connection** — settings, then API base URL, key and model name. The platform runs
   locally and does not proxy your requests anywhere else.
2. **Create an agent** — describe the agent you want; the meta-agent generates its workspace
   (`agent.md` / `skills/` / `knowledge/` / `workflows/`).
3. **Give it work** — open a session and hand it a task. Long-running work is registered as a
   background job, and the agent reports back when it finishes.

When you run from source, **the data root is the cloned directory itself**: `agents/`, `runtime/`
and `shared-pool/` are written there, and deleting the directory cleans everything up. Put it
somewhere else with `PROTO_AGENT_HOME=/some/path`, or change the port with
`API_PORT=9000 npm run serve`.

> To run it in the background instead of occupying your terminal: `npm start` / `npm stop` /
> `npm status` (equivalently `node common/scripts/server.mjs`).
> On Linux / macOS you can install with `bash common/scripts/install.sh` instead: it installs both
> packages and writes a dependency fingerprint (`node_modules/.deps-fingerprint`) that **`npm start`
> requires before it will launch**. If you installed manually with the two `npm install` commands
> above, that file won't exist — use `npm run serve`.

## Screenshot

![Agent marketplace: every agent is an installable, independently evolving workspace](docs/assets/screenshot-market.en.png)

The marketplace (`/market`). Every card is a complete agent workspace. Installing one lands it in
`agents/<name>/` — an ordinary directory you can edit, fork, and roll back with Git.

## How a team actually works

Four things the platform gives you, all of them real features rather than a diagram:

| You want to… | The platform does it with |
|---|---|
| hand a job to another agent and get an answer back | point-to-point dispatch — the task runs in that agent's own session, and you can keep the conversation going over several rounds |
| split one goal across several agents at once | a collaboration batch: one coordinator fans the work out, every step becomes its own sub-session with its own deliverable, and progress is tracked per step (`plan.md` is readable by every participant) |
| keep the team organised | agent groups — put agents into named groups and work with them as a team, not one long list |
| let the team work without you watching | scheduled runs and background jobs — an agent can be woken on a timetable and report back when it is done |

Because each step produces a real artifact with a checksum and a verdict, a coordinator can reject one
step and re-run only that step — the rest of the team is not disturbed.

## Features

- **Build an agent team** — create as many agents as a job needs; each is an independent worker
  with its own role, assets and Git repo
- **Agents work together** — point-to-point hand-off with replies, multi-agent conversations,
  parallel fan-out to several agents, agent groups, and scheduled autonomous runs
- **Agents encode how they work** — reusable workflows with explicit gates; a unit does not pass
  until its gate passes, so results are accepted on evidence, not on self-report
- **Self-evolving** — an agent that lacks a capability edits its own `skills/`, `knowledge/`,
  `workflows/`; every change is a Git commit you can review or revert
- **File-first** — the filesystem is the single source of truth; Git is versioning, history and rollback
- **An agent is a directory** — create one by creating a directory; fork it, copy it, commit it
- **Pluggable runtimes** — pi-sdk / opencode / codex / claude / dsh; swap models without touching assets
- **Local-first** — binds to localhost by default, no telemetry, data never leaves the machine
- **One codebase, three OSes** — Linux / macOS / Windows; OS differences are confined to `platforms/`

## How it compares

Most agent tooling is a **library you build with**. PutongAgent is an **application you run**: it ships
the UI, the scheduler, the team management and the Git-backed asset store, so the only thing you
write is the agents themselves.

| | PutongAgent | LangChain / LangGraph | CrewAI | OpenClaw |
|---|---|---|---|---|
| What you get | a self-hosted app (UI + API + engine) | a Python/JS library | a Python framework | a personal assistant in chat apps |
| Where agents live | files in a directory, versioned with Git | code in your repo | code + YAML roles | config + plugins |
| What an agent is | `agent.md` + `skills/` + `knowledge/` + `workflows/` + `memory/` | a graph / chain you program | a role with a goal and tools | a session with plugins |
| How quality is enforced | workflow **gates**: a unit cannot pass until its gate passes | whatever you code | whatever you code | guardrails you configure |
| Multi-agent | built in: dispatch, collaboration batches, groups, schedules | via graph orchestration | built in (crews) | sessions and sub-agents |
| Self-improvement | the agent edits its own assets; every change is a commit | you rebuild and re-deploy | you edit the code | skills/plugins you install |
| Hosting | your machine, localhost, no telemetry | wherever you deploy | wherever you deploy | your devices |

If you want a framework to embed agents into an existing service, LangGraph or CrewAI will fit
better. If you want a **team of agents you operate, audit and version like source code**, this is
the one.

---

## Documentation

Long-form design records live in [`docs/`](docs/) (written in Chinese):

| Topic | Document |
|---|---|
| Architecture baseline | [`docs/技术架构设计.md`](docs/技术架构设计.md), [`docs/整体设计.md`](docs/整体设计.md), [`docs/模块设计.md`](docs/模块设计.md) |
| The model layer behind agents | [`docs/Agent提示词与能力地图设计.md`](docs/Agent提示词与能力地图设计.md) |
| Adding a runtime | [`docs/runtime-provider-guide.md`](docs/runtime-provider-guide.md) |
| Detailed design (40+ documents) | [`docs/详细设计/`](docs/详细设计/) — workflow engine, session layer, storage, security, self-evolution, scheduler, and more |
| Roadmap | [`docs/产品Roadmap.md`](docs/产品Roadmap.md) |

Nothing here is required reading to run the platform — it is the reasoning behind it.

## Contributing

Contributions are welcome. The short version: both packages must be installed, `npm run typecheck`,
`npm test` and `npm run build` must pass, and a bug fix needs a test that reproduces the bug.
Details and the architecture rules that are not negotiable are in **[CONTRIBUTING.md](CONTRIBUTING.md)**.

Security problems should **not** go into a public issue — see **[SECURITY.md](SECURITY.md)**.

## Status

Early but functional: the platform runs, the test suite is green, and the core (agents, workflows,
skills, memory, multi-agent dispatch, scheduling) is implemented. The edges are still moving — the
UI, the marketplace integration, and the runtime adapters are the most active areas. Expect breaking
changes before 1.0.

---

## Core design

Every agent is a self-contained workspace with four kinds of assets:

```text
Agent
├── agent.md     # system prompt: who it is, the rules it follows, what it can do
├── skills/      # what it can do (one SKILL.md per skill)
├── knowledge/   # what it knows (wiki entries)
├── workflows/   # how it works (one workflow.yaml per workflow)
└── memory/      # what it remembers long-term
```

```text
Knowledge  → what it knows
Skill      → what it can do
Workflow   → how it works
agent.md   → system prompt (self-definition)
Memory     → long-term state
```

The platform machinery depends only on these assets, plus multi-agent management and Git. There is
no evolution state machine, no benchmark service, and no experience-storage module.

## Workflow execution model

A workflow is a reusable execution capability of an agent:

```text
Unit
 ↓
Action (skill → executed by the runtime)
 ↓
Gate
 ├─ PASS → next unit
 └─ FAIL → retry / backtrack / abort
```

The workflow engine's only job is to execute a chosen workflow reliably. Understanding intent and
picking skills is the agent's job.

## Evolution

Agents are **self-evolving**: when an agent lacks a capability, it improves by editing its own
assets (`agent.md` / `skills/` / `knowledge/` / `workflows/`). Changes are made through a skill
(such as `self-improve`), and Git records versions and makes rollback possible. There is no separate
evolution module — evolution *is* the agent editing its own assets.

---

## Repository layout

```text
PutongAgent/
│
├── common/                    # Shared code (contains no OS-specific logic)
│   ├── engine/
│   │   ├── agent/             # Multi-agent management (Workspace / Repository / SkillRunner)
│   │   ├── workflow/          # Workflow engine (load / schedule / gate)
│   │   ├── knowledge/         # Knowledge store
│   │   ├── runtime/           # Runtime adapters (pi / opencode / codex / claude / dsh)
│   │   ├── session/           # Conversation sessions (create / send / abort / persist)
│   │   └── storage/           # Git wrapper
│   ├── server/                # HTTP API + static serving (UI and API share one port)
│   ├── ui/                    # Web UI (agent management + chat + asset browsing)
│   ├── desktop/               # Desktop shell (Windows NSIS / macOS Swift); no release pipeline here
│   ├── dsh-extension/         # DSH streaming extension
│   ├── scripts/               # Install / start-stop / packaging
│   └── tests/
│
├── platforms/                 # The only place that talks to the OS
│   ├── index.ts               # Picks an implementation by process.platform
│   ├── _posix.ts
│   └── <os>/                  # linux / macos / windows
│       ├── os.ts              # Processes, paths, encoding, filenames, shell, data dirs
│       └── shell.ts           # Per-platform entry for the desktop shell
│
├── meta-agent/                # Meta-agent: agent.md + skills/ + knowledge/ + workflows/
├── agents/                    # Agents you create (each its own Git repo, excluded by .gitignore)
│
├── docs/                      # Design and research documents
├── common/brand/              # Single source for brand icons (installers / tray / website)
├── runtime/                   # Runtime data (sessions / model connections, not in Git)
├── package.json
└── tsconfig.json
```

## Meta-agent

`meta-agent/` (at the repository root, owned by the platform) is the meta-agent: it creates and
repairs agents. It is itself an ordinary agent workspace. New agents are forked from the meta-agent,
inheriting its core assets, and then evolve independently — no syncing back to the source.

## Design principles

### File-first

```text
Filesystem = Source of Truth
Git        = Version / History / Rollback
```

### Two roles

```text
Agent → does the work
Gate  → accepts the result
```

### Minimalism

The platform provides only: multi-agent management, runtime execution, workflow scheduling,
knowledge storage, sessions, and Git. No database, no separate benchmark service, no separate
asset registry.

---

## Development

The UI is a separate package (the root has no workspaces), so **both need installing**:

```bash
bash common/scripts/install.sh    # installs root + common/ui, writes the dependency fingerprint
npm run typecheck && npm test     # type check + full test suite
npm run build                     # tsc + UI build, output in dist/ and common/ui/dist/
```

## Ports and processes

```bash
npm start                 # start API + UI in the background (= node common/scripts/server.mjs start)
npm status                # show status and health
npm restart               # restart
npm stop                  # stop

npm run serve             # build both, single origin: UI and API share port 8091
npm run api               # build, then run the API only in the foreground (8091)

common/scripts/server.sh start   # POSIX-only thin wrapper: API via server.mjs, plus a Vite dev server (8092)
```

When started in the background, the API PID and log live in `$XDG_RUNTIME_DIR/proto-agent/api.pid`
and `~/.local/state/proto-agent/logs/api.log` (only the Vite dev server started by
`common/scripts/server.sh` uses `.run/ui.pid` and `.run/ui.log` inside the repo). Stopping goes by
PID and never touches processes outside the script.

| Service | Port | Environment override |
|---------|------|----------------------|
| Agent API (backend) | `8091` | `API_PORT` |
| Web UI (Vite dev server, proxies `/api` → `8091`) | `8092` | `UI_PORT` |

- Single-origin mode (`npm run serve`, packaged builds): UI and API **both** on `http://localhost:8091`; there is no `8092`
- Development mode: the Vite dev server listens on `http://localhost:8092` and proxies `/api` to `8091`
- API only: `npm run api` (8091 only)
- Health check: `curl http://localhost:8091/api/runtime`

## License

[MIT](https://opensource.org/license/mit) (full text in `LICENSE`): **anyone may use, modify,
distribute and sell this software, including commercially and in closed-source products.**

The only condition: keep the copyright notice and the permission notice in copies or substantial
portions of the Software. There is no source-sharing obligation and no copyleft — you can run a
modified version as a proprietary product or service.

Commercial support and custom development are available from Xi'an Wenyao Zhixing Technology Co., Ltd.
(`wenyaozhixing@qq.com`). This does not change any rights granted to you by the MIT License.

Product site: <https://www.putongagent.com/> · Enterprise plans: <https://www.putongagent.com/pricing/>

## Differences from the commercial build

This repository is the **community edition**: the marketplace is complete, but it **does not include
the payment layer**. Compared with the commercial build, it omits (design records in
`docs/详细设计/33-钱包与交易闭环设计.md` and `28-Agent市场接入设计.md`; implementation not in this repo):

- WeChat Pay / Alipay checkout, order queries and callbacks
- Wallet, refunds, payouts and author revenue settlement (client `common/engine/market/pay.ts`,
  server `common/server/routes/market-pay.ts`)
- Purchase buttons and QR-code checkout modals

Everything else in the marketplace remains: browsing, search, install, update, publishing and review.
Paid listings still appear in the list with their price shown, but installing one returns
`402 payment_required` on the server — "there are paid listings, and this build does not take
payments" is stated plainly rather than pretending those listings are free.
