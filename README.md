<div align="center">

# manki-token-service

**The Cloudflare Worker behind [Manki](https://github.com/manki-review/manki)'s GitHub App.**

It schedules every review from the App's webhooks, hands each Manki run a token scoped to its own repository,<br>
and keeps the state of every pull request, so the runs themselves hold almost no power.

[![CI](https://github.com/manki-review/token-service/actions/workflows/ci.yml/badge.svg)](https://github.com/manki-review/token-service/actions/workflows/ci.yml)
[![Deploy](https://github.com/manki-review/token-service/actions/workflows/deploy.yml/badge.svg)](https://github.com/manki-review/token-service/actions/workflows/deploy.yml)
[![Log watch](https://github.com/manki-review/token-service/actions/workflows/log-watch.yml/badge.svg)](https://github.com/manki-review/token-service/actions/workflows/log-watch.yml)
<br>
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)
[![Durable Objects](https://img.shields.io/badge/Durable_Objects-SQLite-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/durable-objects/)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

`https://manki-api.dustinface.me`

[What it does](#what-it-does) · [Architecture](#architecture) · [Life of a review](#life-of-a-review) · [Endpoints](#endpoints) · [Security model](#security-model) · [Operations](#operations) · [Development](#development)

</div>

---

## What it does

| | Responsibility | In one sentence | Reference |
|---|---|---|---|
| 1 | **Review scheduling** | Verifies the App's webhooks, queues work per pull request, merges repeated pushes into one review and starts the Manki workflow with `workflow_dispatch`. | [coordinator](docs/coordinator.md) |
| 2 | **Decisions without a run** | Answers `/manki help` and the allow list commands, checks write access, and applies skip rules, drafts with their notice, pauses, base conflicts and one review per head commit, all without spending a runner. | [coordinator](docs/coordinator.md#decisions-without-a-run) |
| 3 | **Waiting check** | Puts a queued `Manki` check on the commit the moment a review is queued or dispatched, and makes sure every check it created ends. | [waiting check](docs/waiting-check.md) |
| 4 | **Settings boxes** | Applies the ticks in Manki's progress comment: Pause, Review again, Deeper review, Cancel, Review this draft and Review every push. Routes the ticks of the boxes Manki puts below a next step in its other messages. | [settings boxes](docs/settings-boxes.md) |
| 5 | **Tokens** | Gives the run a coordinator dispatched a GitHub App token for its own repository only, with the fewest permissions and no push. | [tokens](docs/tokens.md) |
| 6 | **PR state** | Keeps what is queued and running, the last reviewed commit, the last approval and the pause of each PR, so Manki never parses its own comments. | [PR state](docs/state.md) |
| 7 | **Thread resolution** | Resolves and reopens Manki's review threads for the run, which GitHub only allows with `contents: write`. | [thread resolution](docs/resolve.md) |
| 8 | **Review memory** | Stores each public repository's memory entries and fix-rate history in a Durable Object of its own, and cleans them up daily. | [memory](docs/memory.md) |
| 9 | **Reconciler** | Every 5 minutes, redelivers failed webhooks and catches up pull requests whose head never got a review. | [reconciler](docs/reconciler.md) |
| 10 | **Log watch** | Every hour, scans the Worker's logs for warning signs and keeps one GitHub issue open while they last. | [operations](docs/operations.md#log-watch) |

## Architecture

```mermaid
flowchart LR
    EV(["GitHub<br/>App webhooks"])

    subgraph CF["Cloudflare Worker: manki-api.dustinface.me"]
        direction TB
        ROUTER["Router<br/>signature, account, routing"]
        LIM["InstallationLimiter<br/>one per installation"]
        REC["Reconciler<br/>cron every 5 minutes"]
        COORD["PrCoordinator<br/>one per PR, SQLite"]
        MEM["RepoMemory<br/>one per repository, SQLite"]
        API["Run API<br/>/token /state /resolve /memory"]
        ROUTER --> LIM
        ROUTER --> COORD
        REC --> COORD
        COORD <--> API
        API --> MEM
    end

    RUN["Manki run<br/>GitHub Actions"]
    PR(["Pull request<br/>review, threads, Manki check"])

    EV -- "POST /webhook" --> ROUTER
    COORD -- "workflow_dispatch" --> RUN
    RUN <-- "OIDC token,<br/>scoped token" --> API
    RUN --> PR
```

The coordinator also writes to the pull request itself where no run is needed: the waiting check, skip and conflict notes, the notice with its review boxes on a pull request from a fork, reactions and `/manki help` answers. The reconciler talks to GitHub too, to redeliver failed webhooks and find pull requests that missed a review.

Four [Durable Objects](https://developers.cloudflare.com/durable-objects/) hold all state:

| Durable Object | One per | Holds |
|---|---|---|
| `PrCoordinator` | Pull request or issue (`<repository id>:<number>`) | Seen deliveries, the work queue of each lane, active runs, PR state and settings |
| `InstallationLimiter` | App installation | The hourly count of stored deliveries from people without write access |
| `Reconciler` | Whole Worker (singleton) | The opt-in registry, each repository's allow list and the webhook redelivery scan position |
| `RepoMemory` | Public repository (`<repository id>`) | Memory entries, fix-rate rows and the daily activity counts of the statistics |

## Life of a review

```mermaid
sequenceDiagram
    autonumber
    actor Dev as Developer
    participant GH as GitHub
    participant W as Worker
    participant C as PrCoordinator
    participant R as Manki run

    Dev->>GH: push to a pull request
    GH->>W: POST /webhook (pull_request.synchronize)
    W->>W: verify signature, check account, route
    W->>C: queue a review in the state lane
    W-->>GH: 202
    Note over C: alarm: dedup, skip rules, draft,<br/>pause, conflict, one PR per head
    C->>GH: create Manki check "Waiting for a runner"
    C->>GH: workflow_dispatch manki.yml
    GH->>R: start the run
    R->>W: POST /token (OIDC)
    W->>C: is this the dispatched run?
    W-->>R: scoped token and the waiting check
    R->>W: POST /state
    R->>GH: post the review, complete the check
    R->>W: POST /resolve, /memory/*, /state/report
    GH->>W: POST /webhook (workflow_run.completed)
    W->>C: end the run, start the next item
```

## Endpoints

Every endpoint except `/webhook` takes the run's [GitHub OIDC token](https://docs.github.com/en/actions/security-for-github-actions/security-hardening-your-deployments/about-security-hardening-with-openid-connect) as the bearer token. Only the weekly statistics endpoint accepts a workflow outside the runs a coordinator dispatched.

| Endpoint | Called by | Does | Reference |
|---|---|---|---|
| `POST /webhook` | GitHub App | Receives deliveries, checked by HMAC signature | [coordinator](docs/coordinator.md#receiving-deliveries) |
| `POST /token` | Manki run | Mints a scoped installation token | [tokens](docs/tokens.md) |
| `POST /state` | Manki run | Reads the PR's queue, active runs, last review, approval, pause and settings | [PR state](docs/state.md) |
| `POST /state/report` | The PR's active run | Records the reviewed commit, an approval or its withdrawal, and a pause | [PR state](docs/state.md) |
| `POST /resolve` | Manki run | Resolves or reopens one of Manki's threads | [thread resolution](docs/resolve.md) |
| `POST /access` | Manki run | Says whether an account is on the repository's allow list | [allow list](docs/coordinator.md#allow-list) |
| `POST /memory/read` | Run of a public repository | Reads the repository's memory entries, by path and status | [memory](docs/memory.md#entries) |
| `POST /memory/write`, `/memory/merge`, `/memory/move`, `/memory/retire`, `/memory/remove` | Run of a public repository | Writes, merges, moves, retires or removes one entry | [memory](docs/memory.md#entries) |
| `POST /memory/use` | Run of a public repository | Counts uses and moves scores of entries in one write | [memory](docs/memory.md#entries) |
| `POST /memory/fix-rate/append`, `/memory/fix-rate/read` | Run of a public repository | Records a merged PR's fix-rate row, returns the newest rows | [memory](docs/memory.md#fix-rate-and-statistics) |
| `POST /memory/stats` | Run of a public repository | Returns the counts of the weekly statistics | [memory](docs/memory.md#fix-rate-and-statistics) |
| `POST /weekly-stats` | Manki’s weekly report | Reads selected fix-rate rows and seven days of counts for two public repositories | [weekly report](docs/memory.md#weekly-report) |

## Security model

The Worker holds the App's private key, so the runs never do. What a run can reach:

- **Only the dispatched run gets review access.** Other workflows get `403`. The separate read-only `/weekly-stats` endpoint checks the reporting workflow on `main` and pins both target repository ids.
- **Only its own repository.** Every token covers the one repository in the OIDC `repository_id` claim, and every coordinator is named from that claim, never from the request body.
- **No push.** `contents` is capped at `read` and `actions` at `read`. The writes that need more, such as resolving a thread, happen inside the Worker with a token minted for that call alone.
- **Outsiders pay only their own share.** Webhooks are accepted only for listed accounts, deliveries are deduplicated for 7 days, and comments from people without write access are capped per installation.
- **Every token is audited.** Each mint logs one `token_minted` line with its purpose, repository and permissions, never the token. See [audit log](docs/tokens.md#audit-log).

## Operations

| Topic | In short | Reference |
|---|---|---|
| Configuration | Secrets `APP_ID`, `APP_PRIVATE_KEY`, `WEBHOOK_SECRET` (plus optional ones), switches in `wrangler.toml` | [configuration](docs/operations.md#configuration) |
| Deployment | A merge to `main` that changes the Worker deploys from GitHub Actions after the owner approves | [deployment](docs/operations.md#deployment) |
| Log watch | Hourly scan of Workers Logs that opens one issue for warning signs | [log watch](docs/operations.md#log-watch) |
| Cost | Runs on the Workers Free plan, with the request budget explained | [cost](docs/operations.md#cost-on-the-workers-free-plan) |

## Development

```sh
npm install
npm run dev        # local dev server
npm run typecheck  # type-check the Worker and the tests
npm test           # run the tests
npm run deploy     # deploy by hand, outside the workflow
```

<details>
<summary>Source layout</summary>

| Path | Holds |
|---|---|
| `src/index.ts` | Entry point and routing of requests and the cron |
| `src/webhook.ts`, `src/signature.ts`, `src/routing.ts` | Webhook verification and routing to lanes |
| `src/coordinator.ts`, `src/dispatch.ts`, `src/opt-in.ts` | `PrCoordinator`: queues, dispatch, opt-in |
| `src/limiter.ts` | `InstallationLimiter` |
| `src/reconciler.ts` | `Reconciler`: redelivery and catch-up |
| `src/oidc.ts`, `src/run-check.ts`, `src/app-jwt.ts`, `src/github.ts`, `src/permissions.ts` | OIDC checks, the dispatched-run check and token minting |
| `src/state.ts`, `src/resolve.ts`, `src/memory.ts`, `src/access.ts` | `/state`, `/resolve`, `/memory` and `/access` |
| `src/weekly-stats.ts` | Weekly report access and target checks |
| `src/repo-memory.ts` | `RepoMemory`: memory entries, fix-rate rows and the daily clean-up |
| `scripts/log-watch/` | The hourly log watch |

</details>
