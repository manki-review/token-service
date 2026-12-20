# Memory

Each public repository's review memory lives in a `RepoMemory` Durable Object with SQLite storage, one per repository. The object holds the memory entries and the fix-rate rows of merged pull requests. The Worker only stores, filters and cleans up: ranking and selection run in the Manki Action, which has no CPU limit per request.

**One object per repository.** For `/memory/*`, the object is named by the OIDC `repository_id` claim, never by the body, so a run can only read and write its own repository's memory. A renamed repository keeps its memory, and a repository deleted and created again under the same name starts empty. Each call runs its SQL without awaiting in between, so the writes of parallel runs never interleave.

**Identity.** Every `/memory/*` endpoint takes the run's OIDC token as the bearer token and a JSON body with `owner`, `repo` and `pr`, the PR or issue number of the run. The token must be for that repository, from `workflow_dispatch`, from a workflow file of the repository on a branch, as for `/token`. The coordinator of `pr` must hold the token's `run_id` as dispatching or running, from that workflow file, on the default branch. Otherwise the answer is `403` with `Only the run Manki dispatched may use memory: <reason>` and a `memory_refused` log line, before the Worker touches the store.

**Public repositories only.** The service's operator keeps what the store holds, so a private repository never uses it. A token whose `repository_visibility` claim is not `public`, such as `private`, `internal` or a missing claim, gets `403` with `Only a public repository may use memory: repository visibility is <visibility>` and a `memory_refused` log line. This check comes before the dispatched-run check. A private repository keeps its memory in a memory repository of its own through the Action's `memory.repo`.

## Entries

An entry is a `decision`, which can hide the same finding on the same unchanged lines, or a `fact`, which only informs reviewers. The Action decides what is written. The store keeps what it gets, so redacting secrets is the caller's job.

| Field | Value |
|---|---|
| `id` | Set by the store, a positive integer that is never used again |
| `kind` | `decision` or `fact` |
| `text` | One short sentence, one line of at most 500 characters |
| `words` | The maintainer's own words, at most 4,000 characters, empty when none |
| `scope` | `lines`, `file`, `glob`, `symbol` or `repo` |
| `pattern` | The path glob of a `glob` scope or the symbol of a `symbol` scope, `null` for the others |
| `file` | The cited path. Required for a `lines` or `file` scope |
| `start_line`, `end_line`, `hash` | The cited lines and the lower case hex hash of them and a few lines around them, which the Action computes. All three or none, and only with `file`. Required for a `lines` scope |
| `category` | The finding's category, or `null` |
| `severity` | `warning` or `note` for a decision, `null` for a fact. A decision on a blocker is refused |
| `sources` | 1 to 20 sources of `{ url, by }`: the https URL of the thread or comment and the login of who decided |
| `score` | Starts at 2. A merge adds 1, `/memory/use` moves it by 1, and the entry is removed at 0 |
| `hits`, `last_hit` | How often the entry was used, and when it was last used or merged, `0` and `null` at first |
| `created_at` | When it was written |
| `status`, `retired_at` | `active`, or `retired` with the time it was retired |
| `checked_merge_at` | The merge time of the newest merge the entry was checked against, `null` before the first check |

Times are ISO 8601 strings.

**`POST /memory/read`** with `{ paths?, status? }` returns `{ entries }` in id order.

- `paths`: at most 5,000 paths. With them, a read returns the entries whose `file` is one of them, and every entry of a `glob`, `symbol` or `repo` scope, which the Action matches itself. Without them, every entry.
- `status`: `active` (the default), `retired` or `all`.

**`POST /memory/write`** with `{ entry }` stores a new active entry from the fields above that a run sets, and returns `{ entry }` as stored. A field that breaks a rule above gets `400` naming the field. When the kind is then over its cap, the active entries of that kind unused the longest are retired. Logs `memory_write` with the id and kind.

**`POST /memory/merge`** with `{ id, source, text? }` merges the same memory into active entry `id`: the score rises by 1, `source` is added (moved to the end when it is there already, at most 20 kept), and `text`, when given, replaces the sentence. `last_hit` is set, so the merge renews the entry for the expiry and the caps like a use. Scope and cited lines never change. Returns `{ entry }`, `404` for no such entry and `409` for a retired one. Logs `memory_merge`.

**`POST /memory/move`** with `{ id, file, start_line?, end_line?, hash?, scope?, merged_at? }` sets where active entry `id` points, also in a renamed file. An entry that cites lines needs the new `start_line`, `end_line` and `hash`, and one that cites none takes none. The id, scope, score, hits and sources stay. Returns `{ entry }`, `404` for no such entry, and `409` for a retired entry, an entry without a file, lines that do not match the entry's, or a `scope` other than the entry's own. Logs `memory_move`. See [Merge order](#merge-order) for `merged_at`.

**`POST /memory/retire`** with `{ id }` retires entry `id` and returns `{ entry }`. An entry retired already keeps its time. `404` for no such entry. Logs `memory_retire`.

**`POST /memory/remove`** with `{ id, merged_at? }` removes entry `id` and returns `{ id }`, or `404`. Logs `memory_remove`. See [Merge order](#merge-order) for `merged_at`.

**`POST /memory/use`** with `{ changes }` applies 1 to 100 changes of `{ id, hit?, score? }` in one write. `hit: true` adds a hit and sets `last_hit`, and `score` (`1`, `-1` or `0`) moves the score. A change must do at least one of them. An entry whose score falls to 0 is removed. Returns `{ updated, removed, missing }`, the ids of each. Logs `memory_use`.

### Merge order

The job of an older merge can run after the job of a newer one, as a rerun or when two jobs overlap. A run that checks entries at a merge therefore sends the pull request's `merged_at`, an ISO 8601 time in UTC, with `/memory/move` and `/memory/remove`. The store compares it with the entry's `checked_merge_at` in the same write:

- When `checked_merge_at` is later than `merged_at`, a newer merge has checked the entry already. It stays as it is, the reply is `200` with `{ entry }` as stored, also for a removal, and the log line carries `kept: true`.
- Otherwise the change applies, and a move stores `merged_at` as the new `checked_merge_at`. The same merge can therefore run again.

A run that finds an entry still in place sends a move to that same place, so the store knows the merge checked it. Such a move does not count as `moved` in the statistics. Without `merged_at`, a change always applies and leaves `checked_merge_at` alone.

## Daily clean-up

The first write sets a daily alarm, which runs while the object holds entries or activity counts and needs no checkout:

1. A fact neither used nor written for 90 days is retired. Decisions have no time expiry.
2. A repository keeps at most 200 active decisions and 300 active facts. Past a cap, the entries unused the longest are retired.
3. An entry retired for 30 days is removed.
4. Activity counts older than 90 days are removed.

When it retired or removed anything, it logs `memory_cleanup` with the repository id and the counts.

## Fix rate and statistics

**`POST /memory/fix-rate/append`** with `{ row }` records the fix-rate row of the run's merged PR `pr`: a JSON object of at most 16 KB, or `413`. A PR has one row, so a run that records it again replaces it. Returns `{ replaced }`. There is no limit on the number of rows. Logs `memory_fix_rate_append`.

**`POST /memory/fix-rate/read`** with `{ limit? }` returns `{ rows }`, the newest `limit` rows (1 to 1,000, 100 by default), newest first.

**`POST /memory/stats`** with `{ days? }` returns the counts of the weekly statistics for the last `days` days (1 to 90, 7 by default), counted by whole UTC days:

```json
{
  "since": "2026-11-24T00:00:00.000Z",
  "entries": { "decision": { "active": 12, "retired": 1 }, "fact": { "active": 40, "retired": 3 } },
  "fix_rate_rows": 680,
  "activity": { "written": { "fact": 4 }, "merged": { "decision": 1 }, "used": { "fact": 9 }, "expired": { "fact": 2 } }
}
```

`activity` counts, by kind, the entries `written`, `merged`, `moved`, `retired` and `removed` by runs, `used` (hits), and `expired`, `capped` and `purged` by the clean-up. An action with no count is left out.

## Weekly report

`POST /weekly-stats` takes `{ owner: "manki-review", repo: "manki", target, prs }` with the reporting workflow's OIDC bearer token. It checks the same signature, audience, account rate limit and installation as other workflow requests. Only a scheduled or manually dispatched run of `manki-review/manki/.github/workflows/review-stats.yml` on `refs/heads/main` qualifies. The caller must be public and match the pinned repository and owner ids. A different reusable workflow cannot use that identity.

`target` can be `manki-review/manki` or `manki-review/token-service`. The Worker checks the App installation and looks up the pinned repository id on GitHub to verify the public name and visibility. It does so with a `metadata: read` token for that repository alone, which stays inside the Worker. An unapproved caller or target gets `403`. A failed token mint, lookup or store read fails the request. The job gets no installation token, memory entries or write access. All `/memory/*` calls still require the dispatched review run.

`prs` holds up to 40 positive PR numbers. The response `{ rows, stats }` contains only stored fix-rate rows for those numbers, plus the same counts as `/memory/stats` with seven days. A missing row is normal for a PR reviewed before the store started. A row naming a different PR from its storage key fails the read.

## Errors

Every `/memory/*` endpoint answers `400` for a body without a positive integer `pr` or with a field that breaks its rule, `413` for a body over 1 MiB (also without `Content-Length`, and for `/token` and `/state` too), `429` when the account is over its share of requests (`ACCOUNT_RATE_LIMIT`, shared with `/token` and `/state`), `404` when the App is not installed on the requesting repository, and `500` with `{ error, request_id }` when the store fails. The details go to a `request_failed` log line under that request id.
