import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INSTALLATION_CACHE_MS } from '../src/github';
import { ENTRY_CAPS, type NewEntry, RepoMemory } from '../src/repo-memory';
import {
  apiRequests,
  dispatchedEnv,
  DISPATCHED_RUN_ID,
  freezeClock,
  logged,
  oidcToken,
  OWNER,
  postToken,
  REPO,
  RUNTIME_ENV,
  stubGitHub,
} from './helpers';

const DAY = 24 * 60 * 60_000;
const SOURCE = { url: 'https://github.com/manki-review/manki/pull/7#discussion_r1', by: 'maintainer' };
const DECISION = {
  kind: 'decision', text: 'The retry loop is bounded by the caller.', words: 'The caller caps retries.', scope: 'lines',
  file: 'src/retry.ts', start_line: 10, end_line: 14, hash: 'a1b2c3d4e5f60718', category: 'correctness', severity: 'warning', sources: [SOURCE],
};
const FACT = { kind: 'fact', text: 'The input is checked in `parse.ts`.', scope: 'glob', pattern: 'src/parse/**', sources: [SOURCE] };

let log: ReturnType<typeof vi.spyOn>;
let advance: (ms: number) => number;
/** Each test uses a repository id of its own, so no test sees the memory another one wrote. */
let repositoryId = 500_000;
/** The clock a test left behind. The next test starts past it, so it looks up the installation again. */
let lastClock = Date.now();

beforeEach(() => {
  advance = freezeClock(lastClock + INSTALLATION_CACHE_MS);
  repositoryId++;
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  stubGitHub();
});

afterEach(() => {
  lastClock = Date.now();
  vi.useRealTimers();
});

const { env } = dispatchedEnv();
const memory = () => RUNTIME_ENV.REPO_MEMORY.getByName(String(repositoryId));

async function call(operation: string, body: Record<string, unknown> = {}, options: { env?: typeof env; claims?: Record<string, unknown> } = {}) {
  const token = await oidcToken({ claims: { repository_id: String(repositoryId), ...options.claims } });
  const response = await postToken({ env: options.env ?? env, path: `/memory/${operation}`, token, body: { owner: OWNER, repo: REPO, pr: 7, ...body } });
  return { status: response.status, body: await response.json() as Record<string, any> };
}

async function write(entry: Record<string, unknown>): Promise<Record<string, any>> {
  const { status, body } = await call('write', { entry });
  expect(status).toBe(200);
  return body.entry;
}

describe('/memory entries', () => {
  it('writes an entry with the store\'s own id, counters and status, and reads it back', async () => {
    const written = await write(DECISION);
    expect(written).toEqual({
      ...DECISION, id: 1, pattern: null, score: 2, hits: 0, last_hit: null, created_at: new Date(Date.now()).toISOString(), status: 'active', retired_at: null,
      checked_merge_at: null,
    });
    expect(await write({ ...FACT, words: undefined })).toMatchObject({ id: 2, words: '', file: null, start_line: null, severity: null, category: null });
    expect((await call('read')).body.entries.map((entry: { id: number }) => entry.id)).toEqual([1, 2]);
    expect(logged(log, 'memory_write')).toMatchObject([{ repository: `${OWNER}/${REPO}`, pr: 7, run_id: String(DISPATCHED_RUN_ID), id: 1, kind: 'decision' }, { id: 2 }]);
    // The daily clean-up starts with the first entry.
    expect(await runInDurableObject(memory(), (_instance, state) => state.storage.getAlarm())).toBe(Date.now() + DAY);
  });

  it('keeps each repository\'s memory in the object of its repository id claim', async () => {
    await write(DECISION);
    expect((await call('read', {}, { claims: { repository_id: String(repositoryId + 1_000_000) } })).body).toEqual({ entries: [] });
    expect((await call('read')).body.entries).toHaveLength(1);
  });

  it('reads the entries of the given paths, every glob, symbol and repo entry, and the given status', async () => {
    const lines = await write(DECISION);
    const file = await write({ ...DECISION, scope: 'file', file: 'src/other.ts', start_line: null, end_line: null, hash: null });
    const glob = await write(FACT);
    const symbol = await write({ ...FACT, scope: 'symbol', pattern: 'parseConfig', file: 'src/config.ts' });
    const repo = await write({ ...FACT, scope: 'repo', pattern: null });
    const ids = async (body: Record<string, unknown>) => (await call('read', body)).body.entries.map((entry: { id: number }) => entry.id);
    expect(await ids({ paths: ['src/retry.ts'] })).toEqual([lines.id, glob.id, symbol.id, repo.id]);
    expect(await ids({ paths: [] })).toEqual([glob.id, symbol.id, repo.id]);
    expect(await ids({})).toEqual([lines.id, file.id, glob.id, symbol.id, repo.id]);
    await call('retire', { id: file.id });
    expect(await ids({ paths: ['src/other.ts'], status: 'retired' })).toEqual([file.id]);
    expect(await ids({ status: 'all' })).toEqual([lines.id, file.id, glob.id, symbol.id, repo.id]);
    expect(await call('read', { status: 'gone' })).toEqual({ status: 400, body: { error: 'status must be one of active, retired, all' } });
    expect(await call('read', { paths: ['a\nb'] })).toEqual({ status: 400, body: { error: 'paths must hold at most 5000 paths of at most 500 characters' } });
  });

  it.each([
    ['a kind it does not know', { kind: 'rule' }, 'entry.kind must be one of decision, fact'],
    ['text over two lines', { text: 'One.\nTwo.' }, 'entry.text must be one line of at most 500 characters'],
    ['a scope it does not know', { scope: 'module' }, 'entry.scope must be one of lines, file, glob, symbol, repo'],
    ['a decision on a blocker', { severity: 'blocker' }, 'entry.severity must be warning or note for a decision, and null for a fact'],
    ['a fact with a severity', { kind: 'fact', severity: 'note' }, 'entry.severity must be warning or note for a decision, and null for a fact'],
    ['a lines scope without lines', { start_line: null, end_line: null, hash: null }, 'entry.start_line, entry.end_line and entry.hash go together with entry.file, and a lines scope needs them'],
    ['lines without a hash', { hash: undefined }, 'entry.start_line, entry.end_line and entry.hash go together'],
    ['lines without a file', { scope: 'repo', file: null }, 'entry.start_line, entry.end_line and entry.hash go together with entry.file, and a lines scope needs them'],
    ['lines that end before they start', { start_line: 14, end_line: 10 }, 'entry.start_line and entry.end_line must be lines with start_line at most end_line'],
    ['a hash that is not hex', { hash: 'not a hash' }, 'entry.hash must be a lower case hex hash'],
    ['a file scope without a file', { scope: 'file', file: null, start_line: null, end_line: null, hash: null }, 'entry.file must be a path of at most 500 characters, and is required for a lines or file scope'],
    ['a glob scope without a pattern', { scope: 'glob' }, 'entry.pattern must be one line of at most 200 characters for a glob or symbol scope, and null otherwise'],
    ['a pattern on a lines scope', { pattern: 'src/**' }, 'entry.pattern must be one line of at most 200 characters for a glob or symbol scope, and null otherwise'],
    ['no source', { sources: [] }, 'entry.sources must hold 1 to 20 sources'],
    ['a source that is no https url', { sources: [{ url: 'javascript:alert(1)', by: 'x' }] }, 'each source must be { url, by } with an https url and the login of who decided'],
  ])('refuses to write %s', async (_case, change, error) => {
    expect(await call('write', { entry: { ...DECISION, ...change } })).toEqual({ status: 400, body: { error } });
    expect((await call('read', { status: 'all' })).body.entries).toEqual([]);
  });

  it('merges the same memory into an active entry, adding the source once and keeping the more precise text', async () => {
    const { id } = await write(DECISION);
    const other = { url: 'https://github.com/manki-review/manki/pull/9#discussion_r2', by: 'owner' };
    advance(DAY);
    // A merge renews the entry like a use, so the expiry and the caps count from it.
    expect((await call('merge', { id, source: other, text: 'The caller bounds the retry loop to 3 tries.' })).body.entry)
      .toMatchObject({ score: 3, text: 'The caller bounds the retry loop to 3 tries.', sources: [SOURCE, other], hits: 0, last_hit: new Date(Date.now()).toISOString() });
    expect((await call('merge', { id, source: SOURCE })).body.entry)
      .toMatchObject({ score: 4, text: 'The caller bounds the retry loop to 3 tries.', sources: [other, SOURCE], scope: 'lines', file: 'src/retry.ts' });
    expect(await call('merge', { id: 99, source: SOURCE })).toEqual({ status: 404, body: { error: 'there is no entry 99' } });
    await call('retire', { id });
    expect(await call('merge', { id, source: SOURCE })).toEqual({ status: 409, body: { error: `entry ${id} is retired` } });
  });

  it('moves an entry to a renamed file, keeping its id, scope, counters and sources', async () => {
    const lines = await write(DECISION);
    const file = await write({ ...FACT, scope: 'file', pattern: null, file: 'src/old.ts' });
    const repo = await write({ ...FACT, scope: 'repo', pattern: null });
    await call('use', { changes: [{ id: lines.id, hit: true, score: 1 }] });
    const moved = { file: 'src/retry/loop.ts', start_line: 20, end_line: 24, hash: 'ffee0011ffee0011' };
    expect((await call('move', { id: lines.id, scope: 'lines', ...moved })).body.entry)
      .toMatchObject({ id: lines.id, scope: 'lines', ...moved, score: 3, hits: 1, sources: [SOURCE], text: DECISION.text });
    expect((await call('move', { id: file.id, file: 'src/new.ts' })).body.entry).toMatchObject({ id: file.id, file: 'src/new.ts', start_line: null, hash: null });
    expect(logged(log, 'memory_move')).toMatchObject([{ id: lines.id }, { id: file.id }]);
    expect((await call('stats')).body.activity).toMatchObject({ moved: { decision: 1, fact: 1 } });

    expect(await call('move', { id: 99, file: 'src/a.ts' })).toEqual({ status: 404, body: { error: 'there is no entry 99' } });
    expect(await call('move', { id: lines.id, scope: 'file', file: 'src/a.ts' })).toEqual({ status: 409, body: { error: `a move keeps the scope of entry ${lines.id}` } });
    expect(await call('move', { id: lines.id, file: 'src/a.ts' }))
      .toEqual({ status: 409, body: { error: `entry ${lines.id} needs start_line, end_line and hash exactly when it cites lines` } });
    expect(await call('move', { id: file.id, ...moved }))
      .toEqual({ status: 409, body: { error: `entry ${file.id} needs start_line, end_line and hash exactly when it cites lines` } });
    expect(await call('move', { id: repo.id, file: 'src/a.ts' })).toEqual({ status: 409, body: { error: `entry ${repo.id} cites no file to move` } });
    expect(await call('move', { id: lines.id, file: 'src/a.ts', start_line: 3 })).toEqual({ status: 400, body: { error: 'start_line, end_line and hash go together' } });
    expect(await call('move', { id: lines.id })).toEqual({ status: 400, body: { error: 'file must be a path of at most 500 characters' } });
    await call('retire', { id: file.id });
    expect(await call('move', { id: file.id, file: 'src/b.ts' })).toEqual({ status: 409, body: { error: `entry ${file.id} is retired` } });
  });

  describe('checked at merges', () => {
    const [OLDER, NEWER] = ['2026-11-01T10:00:00.000Z', '2026-11-01T11:00:00.000Z'];
    const place = (start: number, file = DECISION.file) => ({ file, start_line: start, end_line: start + 4, hash: DECISION.hash });
    const entries = async () => (await call('read')).body.entries;

    it.each([
      ['moved', place(60)],
      ['moved to a renamed file', place(60, 'src/renamed.ts')],
      ['left in place', place(10)],
    ])('keeps an entry a newer merge %s when the job of an older merge moves or removes it', async (_case, checked) => {
      const { id } = await write(DECISION);
      const { body: { entry } } = await call('move', { id, ...checked, merged_at: NEWER });
      expect(entry).toMatchObject({ ...checked, checked_merge_at: NEWER });

      expect(await call('move', { id, ...place(40), merged_at: OLDER })).toEqual({ status: 200, body: { entry } });
      expect(await call('remove', { id, merged_at: OLDER })).toEqual({ status: 200, body: { entry } });
      expect(await entries()).toEqual([entry]);
      expect(logged(log, 'memory_move')).toMatchObject([{ id }, { id, kept: true }]);
      expect(logged(log, 'memory_remove')).toMatchObject([{ id, kept: true }]);
      const { activity } = (await call('stats')).body;
      expect(activity.moved).toEqual(checked.start_line === DECISION.start_line ? undefined : { decision: 1 });
      expect(activity.removed).toBeUndefined();
    });

    it('applies merges in order and a rerun of the newest one, and a change without a merge time', async () => {
      const { id } = await write(DECISION);
      await call('move', { id, ...place(40), merged_at: OLDER });
      await call('move', { id, ...place(60), merged_at: NEWER });
      expect((await call('move', { id, ...place(61), merged_at: NEWER })).body.entry).toMatchObject({ ...place(61), checked_merge_at: NEWER });
      expect((await call('move', { id, ...place(70) })).body.entry).toMatchObject({ ...place(70), checked_merge_at: NEWER });
      expect(await call('remove', { id, merged_at: NEWER })).toEqual({ status: 200, body: { id } });
      expect(await entries()).toEqual([]);
    });

    it('adds the merge time to a store from before it, whose entries any merge can still move or remove', async () => {
      const { id } = await write(DECISION);
      const other = await write(DECISION);
      await runInDurableObject(memory(), async (_instance, state) => {
        state.storage.sql.exec('ALTER TABLE entries DROP COLUMN checked_merge_at');
        // A new instance on the old schema, as after a deploy.
        const upgraded = new RepoMemory(state, RUNTIME_ENV);
        expect(upgraded.entries(null, 'active')).toMatchObject([{ id, checked_merge_at: null }, { id: other.id, checked_merge_at: null }]);
      });
      expect((await call('move', { id, ...place(40), merged_at: OLDER })).body.entry).toMatchObject({ ...place(40), checked_merge_at: OLDER });
      expect((await call('remove', { id: other.id, merged_at: OLDER })).body).toEqual({ id: other.id });
    });

    it.each(['yesterday', '2026-11-01', '2026-11-01T25:00:00Z', 1_793_527_200_000])('refuses the merge time %s', async (merged_at) => {
      const { id } = await write(DECISION);
      const refused = { status: 400, body: { error: 'merged_at must be an ISO 8601 time in UTC' } };
      expect(await call('move', { id, ...place(40), merged_at })).toEqual(refused);
      expect(await call('remove', { id, merged_at })).toEqual(refused);
    });
  });

  it('retires and removes one entry at a time', async () => {
    const first = await write(DECISION);
    const second = await write(FACT);
    const retiredAt = new Date(Date.now()).toISOString();
    expect((await call('retire', { id: first.id })).body.entry).toMatchObject({ id: first.id, status: 'retired', retired_at: retiredAt });
    advance(DAY);
    // A second retire keeps the first time.
    expect((await call('retire', { id: first.id })).body.entry).toMatchObject({ retired_at: retiredAt });
    expect(await call('remove', { id: second.id })).toEqual({ status: 200, body: { id: second.id } });
    expect(await call('remove', { id: second.id })).toEqual({ status: 404, body: { error: `there is no entry ${second.id}` } });
    expect(await call('retire', { id: second.id })).toEqual({ status: 404, body: { error: `there is no entry ${second.id}` } });
    expect(await call('remove', { id: 'one' })).toEqual({ status: 400, body: { error: 'id must be a positive integer' } });
    expect((await call('read', { status: 'all' })).body.entries.map((entry: { id: number }) => entry.id)).toEqual([first.id]);
  });

  it('counts uses and moves scores in one write, removing an entry whose score falls to 0', async () => {
    const used = await write(DECISION);
    const dropped = await write(FACT);
    advance(1000);
    expect(await call('use', { changes: [{ id: used.id, hit: true, score: 1 }, { id: dropped.id, score: -1 }, { id: dropped.id, hit: true, score: -1 }, { id: 99, hit: true }] }))
      .toEqual({ status: 200, body: { updated: [used.id, dropped.id], removed: [dropped.id], missing: [99] } });
    expect((await call('read')).body.entries).toMatchObject([{ id: used.id, score: 3, hits: 1, last_hit: new Date(Date.now()).toISOString() }]);
    expect(await call('use', { changes: [{ id: used.id }] }))
      .toEqual({ status: 400, body: { error: 'changes must hold 1 to 100 changes of { id, hit, score } that count a hit or move the score by 1' } });
    expect((await call('use', { changes: [{ id: used.id, score: 2 }] })).status).toBe(400);
  });

  it('retires the entries of a kind past its cap, unused the longest first', async () => {
    const store = memory();
    const entry: NewEntry = { ...DECISION, kind: 'decision', scope: 'lines', severity: 'warning', pattern: null };
    const ids: number[] = [];
    for (let i = 0; i < ENTRY_CAPS.decision; i++) {
      ids.push((await store.write(entry)).id);
      advance(1000);
    }
    await store.use([{ id: ids[0], hit: true, score: 0 }]);
    const newest = await store.write(entry);
    const retired = await store.entries(null, 'retired');
    expect(retired.map((row) => row.id)).toEqual([ids[1]]);
    expect((await store.entries(null, 'active')).map((row) => row.id)).toContain(newest.id);
    expect((await store.stats(7)).activity).toMatchObject({ written: { decision: ENTRY_CAPS.decision + 1 }, capped: { decision: 1 }, used: { decision: 1 } });
  });

  it('expires unused facts, purges retired entries and old counts each day, and stops once the store is empty', async () => {
    const store = memory();
    const decision = await write(DECISION);
    const stale = await write(FACT);
    const fresh = await write(FACT);
    await call('retire', { id: decision.id });
    advance(60 * DAY);
    await call('use', { changes: [{ id: fresh.id, hit: true }] });
    advance(31 * DAY);
    await runDurableObjectAlarm(store);
    expect((await call('read', { status: 'all' })).body.entries).toMatchObject([
      { id: stale.id, status: 'retired', retired_at: new Date(Date.now()).toISOString() }, { id: fresh.id, status: 'active' },
    ]);
    expect(logged(log, 'memory_cleanup')).toMatchObject([{ repository_id: String(repositoryId), expired: 1, capped: 0, purged: 1 }]);
    expect((await call('stats', { days: 1 })).body).toEqual({
      since: new Date(Math.floor(Date.now() / DAY) * DAY).toISOString(),
      entries: { decision: { active: 0, retired: 0 }, fact: { active: 1, retired: 1 } },
      fix_rate_rows: 0,
      activity: { expired: { fact: 1 }, purged: { decision: 1 } },
    });
    expect(await runInDurableObject(store, (_instance, state) => state.storage.getAlarm())).toBe(Date.now() + DAY);

    // A decision has no time expiry. Once every entry and count is gone, no alarm is set again.
    await call('remove', { id: stale.id });
    await call('remove', { id: fresh.id });
    advance(91 * DAY);
    await runDurableObjectAlarm(store);
    expect((await call('stats')).body).toMatchObject({ entries: { decision: { active: 0, retired: 0 }, fact: { active: 0, retired: 0 } }, activity: {} });
    expect(await runInDurableObject(store, (_instance, state) => state.storage.getAlarm())).toBeNull();
  });
});

describe('/memory fix rate and stats', () => {
  it('records one row per merged PR and returns the newest rows first', async () => {
    expect(await call('fix-rate/append', { pr: 7, row: { pr: 7, rounds: 1 } })).toEqual({ status: 200, body: { replaced: false } });
    advance(1000);
    await call('fix-rate/append', { pr: 8, row: { pr: 8, rounds: 2 } });
    advance(1000);
    // A run that records its PR again replaces the row.
    expect(await call('fix-rate/append', { pr: 7, row: { pr: 7, rounds: 3 } })).toEqual({ status: 200, body: { replaced: true } });
    expect(await call('fix-rate/read')).toEqual({ status: 200, body: { rows: [{ pr: 7, rounds: 3 }, { pr: 8, rounds: 2 }] } });
    expect(await call('fix-rate/read', { limit: 1 })).toEqual({ status: 200, body: { rows: [{ pr: 7, rounds: 3 }] } });
    expect((await call('stats')).body).toMatchObject({ fix_rate_rows: 2 });
  });

  it.each([
    ['fix-rate/append', { row: [7] }, 400, 'row must be a JSON object'],
    ['fix-rate/append', { row: { a: 'x'.repeat(16 * 1024) } }, 413, 'row is over 16384 bytes'],
    ['fix-rate/read', { limit: 1001 }, 400, 'limit must be an integer from 1 to 1000'],
    ['stats', { days: 0 }, 400, 'days must be an integer from 1 to 90'],
  ])('refuses %s with %j', async (operation, body, status, error) => {
    expect(await call(operation, body)).toEqual({ status, body: { error } });
  });
});

describe('/memory access', () => {
  it('answers no endpoint of the memory files', async () => {
    for (const path of ['/memory/append', '/memory/global']) {
      const response = await postToken({ env, path, token: await oidcToken(), body: { owner: OWNER, repo: REPO, pr: 7 } });
      expect(response.status).toBe(404);
    }
  });

  it('refuses a body over 1 MB before it reads the token', async () => {
    const requests = stubGitHub();
    const response = await call('write', { entry: { ...DECISION, words: 'x'.repeat(1024 * 1024) } });
    expect(response).toEqual({ status: 413, body: { error: 'The body is over 1048576 bytes' } });
    expect(apiRequests(requests)).toEqual([]);
  });

  it('refuses a request that names another repository than the run\'s token', async () => {
    const response = await call('write', { repo: 'other', entry: DECISION });
    expect(response.status).toBe(403);
    expect(logged(log, 'request_failed')).toMatchObject([{ detail: expect.stringContaining(`token is for ${OWNER}/${REPO}, requested ${OWNER}/other`) }]);
  });

  const NOT_DISPATCHED = 'Only the run Manki dispatched may use memory';
  const NOT_PUBLIC = 'Only a public repository may use memory';
  it.each([
    ['a pull_request workflow', { event_name: 'pull_request' }, null, NOT_DISPATCHED, 'event pull_request is not workflow_dispatch'],
    ['a run its coordinator does not hold', {}, 'run 9000 is not active on this PR', NOT_DISPATCHED, 'run 9000 is not active on this PR'],
    ['a private repository', { repository_visibility: 'private' }, null, NOT_PUBLIC, 'repository visibility is private'],
    ['an internal repository', { repository_visibility: 'internal' }, null, NOT_PUBLIC, 'repository visibility is internal'],
    ['a token without a visibility claim', { repository_visibility: undefined }, null, NOT_PUBLIC, 'repository visibility is missing'],
  ])('refuses %s before it touches the store', async (_case, claims, refusal, error, reason) => {
    const requests = stubGitHub();
    const { env: refusing, checks } = dispatchedEnv(refusal);
    expect(await call('write', { entry: DECISION }, { env: refusing, claims })).toEqual({ status: 403, body: { error: `${error}: ${reason}` } });
    // Only the requesting repository's installation is looked up, as for every OIDC endpoint.
    expect(apiRequests(requests).map((request) => new URL(request.url).pathname)).toEqual([`/repos/${OWNER}/${REPO}/installation`]);
    expect(checks).toEqual(refusal === null ? [] : [[`${repositoryId}:7`, DISPATCHED_RUN_ID, null, 'manki.yml', 'refs/heads/main']]);
    expect(logged(log, 'memory_refused')).toMatchObject([{ repository: `${OWNER}/${REPO}`, pr: 7, operation: 'write', reason }]);
    expect(await memory().entries(null, 'all')).toEqual([]);
  });

  it('refuses a body without a positive integer pr', async () => {
    expect(await call('read', { pr: undefined })).toEqual({ status: 400, body: { error: 'pr must be a positive integer' } });
    expect(await call('read', { pr: 0 })).toEqual({ status: 400, body: { error: 'pr must be a positive integer' } });
  });
});

describe('/weekly-stats', () => {
  const reporter = 'manki-review/manki';
  const service = 'manki-review/token-service';
  const claims = {
    repository_id: '1190216666', repository_owner_id: '270828077', event_name: 'schedule',
    workflow_ref: `${reporter}/.github/workflows/review-stats.yml@refs/heads/main`,
  };
  const body = { owner: OWNER, repo: REPO, target: service, prs: [7, 9] };
  const report = async (change = {}, identity = {}) => postToken({
    path: '/weekly-stats', token: await oidcToken({ claims: { ...claims, ...identity } }), body: { ...body, ...change },
  });

  it('reads only the selected PRs and the weekly counts of each public target, including a replaced row', async () => {
    const requests = stubGitHub({ api: {
      [`GET /repos/${service}/installation`]: { body: { id: 123 } },
      'POST /app/installations/123/access_tokens': { body: { token: 'ghs_service', expires_at: '2026-11-05T13:00:00Z', permissions: { metadata: 'read' } } },
      'GET /repositories/1202459902': { body: { full_name: service, visibility: 'public' } },
      'GET /repositories/1190216666': { body: { full_name: reporter, visibility: 'public' } },
    } });
    const options = { claims: { repository: service, repository_id: '1202459902', workflow_ref: `${service}/.github/workflows/manki.yml@refs/heads/main` } };
    for (const row of [{ pr: 7, rounds: 1 }, { pr: 7, rounds: 3 }, { pr: 8, rounds: 1 }]) {
      const response = await call('fix-rate/append', { repo: 'token-service', pr: row.pr, row }, options);
      expect(response.status).toBe(200);
    }
    expect((await call('write', { repo: 'token-service', entry: FACT }, options)).status).toBe(200);
    const stats = (await call('stats', { repo: 'token-service' }, options)).body;
    requests.length = 0;
    const result = await report();
    expect(result.status).toBe(200);
    // The exact reply also shows that the job gets no token.
    expect(await result.json()).toEqual({ rows: [{ pr: 7, rounds: 3 }], stats });
    const mints = requests.filter((request) => request.url.endsWith('/access_tokens'));
    expect(await Promise.all(mints.map((request) => request.json()))).toEqual([{ permissions: { metadata: 'read' }, repository_ids: [1202459902] }]);
    const lookups = requests.filter((request) => request.url.endsWith('/repositories/1202459902'));
    expect(lookups.map((request) => request.headers.get('Authorization'))).toEqual(['Bearer ghs_service']);
    expect(logged(log, 'token_minted').filter((line) => line.purpose === 'weekly_stats')).toMatchObject([
      { repository: service, repository_id: 1202459902, installation_id: 123, permissions: { metadata: 'read' } },
    ]);
    const own = await report({ target: reporter }, { event_name: 'workflow_dispatch' });
    expect(await own.json()).toMatchObject({ rows: [], stats: { fix_rate_rows: 0 } });
  });

  it('refuses other callers and targets and grants no access to the memory endpoints', async () => {
    for (const identity of [
      { repository_id: '1' }, { repository_owner_id: '2' }, { repository_visibility: 'private' },
      { event_name: 'pull_request' }, { ref: 'refs/heads/topic' }, { workflow_ref: claims.workflow_ref.replace('main', 'topic') },
      { workflow_ref: claims.workflow_ref.replace('review-stats', 'manki') }, { job_workflow_ref: 'another' },
    ]) expect((await report({}, identity)).status).toBe(403);
    expect((await report({ target: 'manki-review/other' })).status).toBe(403);
    for (const prs of [undefined, [0], ['7'], Array(41).fill(7)]) expect((await report({ prs })).status).toBe(400);
    for (const operation of ['read', 'write', 'fix-rate/read', 'fix-rate/append', 'stats']) {
      expect((await call(operation, {}, { claims })).status).toBe(403);
    }
    stubGitHub({ repository: { body: { full_name: reporter, visibility: 'private' } } });
    expect((await report({ target: reporter })).status).toBe(403);
    for (const failing of [{ repository: { status: 503 } }, { accessToken: { status: 503 } }]) {
      stubGitHub(failing);
      expect((await report({ target: reporter })).status).toBe(500);
    }
    stubGitHub({ repository: { body: { full_name: reporter, visibility: 'public' } } });
    await call('fix-rate/append', { pr: 7, row: { pr: 9 } }, { claims: { repository_id: claims.repository_id } });
    expect((await report({ target: reporter })).status).toBe(500);
  });
});
