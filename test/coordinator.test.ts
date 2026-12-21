import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DELIVERY_RETENTION_MS,
  MIGRATIONS,
  DISPATCH_BACKOFF_MS,
  DISPATCHES_PER_HOUR,
  CONFLICT_NOTE_MARKER,
  FINISHED_RETENTION_MS,
  draftNotice,
  forkNotice,
  IDLE_RETENTION_MS,
  OPT_IN_TTL_MS,
  backoff,
  POLL_MS,
  QUEUED_MAX_AGE_MS,
  QUEUED_RUN_TIMEOUT_MS,
  REPLY_FIRST_MS,
  RUN_DEADLINE_MS,
  RUN_LOOKUP_TIMEOUT_MS,
  RUNNING_RUN_TIMEOUT_MS,
  type Delivery,
  UNTRUSTED_DISPATCHES_PER_HOUR,
} from '../src/coordinator';
import { allowBox, HELP_REPLY, REFUSAL_MARKER, withSettingsStatus } from '../src/manki';
import { Reconciler, RECONCILER_NAME } from '../src/reconciler';
import { routeDelivery, type Target, type WebhookPayload } from '../src/routing';
import {
  apiRequests,
  APP_ID,
  coordinator,
  freezeClock,
  type GitHubStub,
  INSTALLATION_ID,
  JWKS_URL,
  logged,
  OIDC_JWKS,
  oidcToken,
  OWNER,
  OWNER_ID,
  postToken,
  postWebhook,
  REPO,
  RUNTIME_ENV,
  setDispatchEnabled,
  setTakesOverCheck,
  setWaitingCheckEnabled,
  stubGitHub,
  tableNames,
  workRows,
} from './helpers';
import {
  BOT_SENDER,
  COMMENT_ID,
  DISPATCH_WORKFLOW_YAML,
  EVENT_WORKFLOW_YAML,
  FORK_AUTHOR,
  forkPullRequestEvent,
  HEAD_SHA,
  issueCommentEvent,
  MANKI_AUTHOR,
  pullRequestEvent,
  REPOSITORY_ID,
  REVIEW_ID,
  reviewCommentEvent,
  reviewEvent,
  reviewThreadEvent,
  workflowRunEvent,
  workflowsReply,
} from './payloads';

const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);
/** The first comment of a review thread Manki started. */
/** The Free plan's subrequests per invocation, which one alarm must stay under. */
const SUBREQUEST_LIMIT = 50;
const MANKI_THREAD = { user: { login: 'manki-review[bot]' }, body: 'The sum can overflow.\n\n<!-- manki-finding -->' };
const SHA_3 = '3'.repeat(40);
const SHA_4 = '4'.repeat(40);
const SHA_5 = '5'.repeat(40);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const OPTED_IN: GitHubStub = { api: { 'POST /graphql': workflowsReply({ 'manki-dispatch.yml': DISPATCH_WORKFLOW_YAML }) } };

/** A delivery key with a body hash of its own, since the tests send the same payload as different deliveries. */
function key(id: string, bodyHash: string = crypto.randomUUID()): Delivery {
  return { id, bodyHash };
}

// Storage outlives a single test, so each test works on its own PR number.
let nextNumber = 100;

function pullRequest() {
  const number = nextNumber++;
  const stub = coordinator(REPOSITORY_ID, number);
  return {
    number,
    stub,
    push: (sha: string, action = 'synchronize') => pullRequestEvent(action, { number, head: { sha, repo: { full_name: 'manki-review/manki' } } }),
    botPush: (sha: string, action = 'synchronize') => pullRequestEvent(action, { number, head: { sha, repo: { full_name: 'manki-review/manki' } } }, BOT_SENDER),
    comment: (body: string, action = 'created') => issueCommentEvent(body, { number, action }),
    outsiderComment: (body: string, action = 'created') => issueCommentEvent(body, { number, action, association: 'NONE' }),
    review: () => reviewEvent('submitted', {}, { number }),
    outsiderReview: (id = 3003) => reviewEvent('submitted', { id, author_association: 'NONE' }, { number }),
    resolve: (action = 'resolved') => reviewThreadEvent(action, { number }),
    reply: (body: string, comment: Record<string, unknown> = {}) => reviewCommentEvent(body, { in_reply_to_id: 1, ...comment }, 'created', { number }),
    close: (merged: boolean) => pullRequestEvent('closed', { number, merged }),
    async send(event: string, payload: WebhookPayload, delivery: string = crypto.randomUUID()) {
      const route = routeDelivery(event, payload);
      if (route.type !== 'work' && route.type !== 'close') throw new Error(`Route ${route.type} is not for the coordinator`);
      return stub.receive(key(delivery), route);
    },
  };
}

let advanceClock: (ms: number) => number;
let log: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  advanceClock = freezeClock();
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  setDispatchEnabled(false);
});

afterEach(() => {
  vi.useRealTimers();
  setDispatchEnabled(false);
  setWaitingCheckEnabled(false);
});

describe('PrCoordinator.receive', () => {
  it('refuses a delivery it has seen until the retention runs out', async () => {
    const pr = pullRequest();
    expect(await pr.send('pull_request', pr.push(SHA_1), 'd-1')).toEqual({ accepted: true, effect: 'queued work 1' });
    expect(await pr.send('pull_request', pr.push(SHA_1), 'd-1')).toEqual({ accepted: false, reason: 'duplicate delivery' });
    advanceClock(DELIVERY_RETENTION_MS + 1);
    expect(await pr.send('pull_request', pr.push(SHA_1), 'd-1')).toMatchObject({ accepted: true });
  });

  it('sets an alarm for now once the work is stored', async () => {
    const pr = pullRequest();
    await pr.send('pull_request', pr.push(SHA_1));
    expect(await runInDurableObject(pr.stub, (_instance, state) => state.storage.getAlarm())).toBe(Date.now());
  });

  it('coalesces pushes into one review of the newest head', async () => {
    const pr = pullRequest();
    await pr.send('pull_request', pr.push(SHA_1, 'opened'));
    expect(await pr.send('pull_request', pr.push(SHA_2), 'd-2')).toEqual({ accepted: true, effect: 'merged into work 1' });
    await pr.send('pull_request', pr.push(SHA_3), 'd-3');
    expect(await workRows(pr.stub)).toMatchObject([
      { id: 1, kind: 'review', event: 'pull_request.synchronize', head_sha: SHA_3, delivery: 'd-3', status: 'queued' },
    ]);
  });

  it('turns a queued push review into a comment-triggered review that keeps its place', async () => {
    const pr = pullRequest();
    await pr.send('pull_request', pr.push(SHA_1));
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await pr.send('issue_comment', pr.comment('@manki review'), 'd-request');
    await pr.send('pull_request', pr.push(SHA_2));
    expect(await workRows(pr.stub)).toMatchObject([
      { id: 1, lane: 'state', kind: 'review', event: 'issue_comment.created', head_sha: SHA_2, object_id: 1001, delivery: 'd-request' },
      { id: 2, lane: 'chat', kind: 'comment', event: 'issue_comment.created' },
    ]);
  });

  it('queues thread work in arrival order behind the review', async () => {
    const pr = pullRequest();
    await pr.send('pull_request', pr.push(SHA_1));
    await pr.send('pull_request_review_comment', pr.reply('Fixed'));
    await pr.send('issue_comment', pr.comment('@manki check'));
    await pr.send('issue_comment', pr.comment('@manki remember tabs'));
    expect((await workRows(pr.stub)).map((row) => `${row.lane}:${row.kind}`)).toEqual([
      'state:review', 'state:thread', 'state:comment', 'chat:comment',
    ]);
    // Only a thread reply names its comment, so a running review knows which replies still wait. A box tick in Manki's
    // comment or review is a thread item that names no reply, and a review's id could be another comment's.
    const box = (tick: string) => `- [${tick}] Create an issue for this <!-- manki-box:issue:src/app.ts:1:0123456789ab -->`;
    const ticks = [
      ['pull_request_review_comment', { ...reviewCommentEvent(box('x'), { user: MANKI_AUTHOR }, 'edited', { number: pr.number }), sender: { login: 'alice', type: 'User' } }],
      ['pull_request_review', { ...reviewEvent('edited', { user: MANKI_AUTHOR, node_id: 'PRR_1', body: box('x') }, { number: pr.number }), sender: MANKI_AUTHOR }],
    ] as const;
    for (const [event, payload] of ticks) {
      const route = routeDelivery(event, { ...payload, changes: { body: { from: box(' ') } } });
      if (route.type !== 'work') throw new Error(`Route ${route.type} is not for the coordinator`);
      await pr.stub.receive(key(crypto.randomUUID()), route);
    }
    const rows = await workRows(pr.stub);
    expect(rows.slice(4).map((row) => `${row.kind}:${row.event}`)).toEqual(['thread:pull_request_review_comment.edited', 'thread:pull_request_review.edited']);
    expect(rows.slice(4).every((row) => row.object_id !== null)).toBe(true);
    expect((await pr.stub.state()).queue.map((item) => item.comment_id)).toEqual([null, rows[1]!.object_id, null, null, null, null]);
  });

  it('keeps a review state check queued behind a thread reply', async () => {
    const pr = pullRequest();
    await pr.send('pull_request_review_comment', pr.reply('Fixed'));
    await pr.send('pull_request_review', pr.review());
    await pr.send('pull_request_review_comment', pr.reply('Agreed'));
    expect((await workRows(pr.stub)).map((row) => `${row.kind}:${row.status}`)).toEqual(['thread:queued', 'review_state:queued', 'thread:queued']);
  });

  it('merges review state checks into the queued one, which runs for the newest review', async () => {
    const pr = pullRequest();
    await pr.send('pull_request_review', pr.review());
    expect(await pr.send('pull_request_review', { ...pr.review(), review: { ...pr.review().review, id: 3003 } }, 'd-newest'))
      .toEqual({ accepted: true, effect: 'merged into work 1' });
    expect(await workRows(pr.stub)).toMatchObject([{ kind: 'review_state', object_id: 3003, sender: 'alice', delivery: 'd-newest' }]);
  });

  it('never lets an outsider\'s review replace a trusted review state trigger, and lets trusted work take over an outsider\'s', async () => {
    const pr = pullRequest();
    await pr.send('pull_request_review', pr.review(), 'd-trusted');
    expect(await pr.send('pull_request_review', pr.outsiderReview())).toEqual({ accepted: true, effect: 'merged into work 1' });
    expect(await workRows(pr.stub)).toMatchObject([{ object_id: 2002, delivery: 'd-trusted', trusted: 1 }]);

    const other = pullRequest();
    await other.send('pull_request_review', other.outsiderReview());
    expect(await workRows(other.stub)).toMatchObject([{ trusted: 0, writer: 0 }]);
    // A writer's thread change takes the trigger over, so the check never runs under the outsider's name.
    await other.send('pull_request_review_thread', other.resolve(), 'd-writer');
    expect(await workRows(other.stub)).toMatchObject([
      { event: 'pull_request_review_thread.resolved', object_id: null, delivery: 'd-writer', trusted: 1, writer: 1 },
    ]);

    // A trusted review whose sender may lack write access never replaces a writer's trigger either, since the lookup
    // of its sender could drop the check.
    const third = pullRequest();
    await third.send('pull_request_review_thread', third.resolve(), 'd-resolve');
    const contributor = reviewEvent('submitted', { id: 3004, author_association: 'CONTRIBUTOR' }, { number: third.number });
    expect(await third.send('pull_request_review', contributor)).toEqual({ accepted: true, effect: 'merged into work 1' });
    expect(await workRows(third.stub)).toMatchObject([{ event: 'pull_request_review_thread.resolved', delivery: 'd-resolve', trusted: 1, writer: 1 }]);
  });

  it('queues a thread change as a review state check that merges with the others', async () => {
    const pr = pullRequest();
    expect(await pr.send('pull_request_review_thread', pr.resolve(), 'd-thread')).toEqual({ accepted: true, effect: 'queued work 1' });
    expect(await workRows(pr.stub)).toMatchObject([
      { lane: 'state', kind: 'review_state', event: 'pull_request_review_thread.resolved', object_id: null, delivery: 'd-thread' },
    ]);
    // A review takes over the queued check, since its id is what the dispatch can name.
    expect(await pr.send('pull_request_review', pr.review(), 'd-review')).toEqual({ accepted: true, effect: 'merged into work 1' });
    // A later thread change leaves the review trigger in place.
    expect(await pr.send('pull_request_review_thread', pr.resolve('unresolved'))).toEqual({ accepted: true, effect: 'merged into work 1' });
    expect(await workRows(pr.stub)).toMatchObject([
      { kind: 'review_state', event: 'pull_request_review.submitted', object_id: 2002, delivery: 'd-review', status: 'queued' },
    ]);
  });

  it('merges a review command into the queued one, and queues an edited request on its own', async () => {
    const pr = pullRequest();
    const comment = (id: number, body: string, action = 'created', user = { login: 'alice', type: 'User' }) =>
      ({ ...pr.comment(body, action), comment: { id, body, user, author_association: 'MEMBER' } });
    await pr.send('pull_request', pr.push(SHA_1));
    await pr.send('issue_comment', pr.comment('@manki review'), 'd-request');
    expect(await pr.send('issue_comment', comment(1002, '@manki review again'))).toEqual({ accepted: true, effect: 'merged into work 1' });
    expect(await pr.send('issue_comment', comment(1004, '@manki review now', 'edited'))).toEqual({ accepted: true, effect: 'queued work 2' });
    // A command after the edit still joins the queued command.
    expect(await pr.send('issue_comment', comment(1005, '@manki review'), 'd-newest')).toEqual({ accepted: true, effect: 'merged into work 1' });
    await pr.send('pull_request', pr.push(SHA_2));
    // The merged item names the newest command, whose comment the run then reads.
    expect(await workRows(pr.stub)).toMatchObject([
      { id: 1, event: 'issue_comment.created', object_id: 1005, sender: 'alice', head_sha: SHA_1, delivery: 'd-newest' },
      { id: 2, event: 'issue_comment.edited', object_id: 1004, head_sha: SHA_2 },
    ]);
  });

  it('queues an outsider\'s review request on its own, so it neither takes over nor joins a push review', async () => {
    const pr = pullRequest();
    await pr.send('pull_request', pr.push(SHA_1));
    expect(await pr.send('issue_comment', pr.outsiderComment('@manki review'))).toEqual({ accepted: true, effect: 'queued work 2' });
    expect(await pr.send('pull_request', pr.push(SHA_2))).toEqual({ accepted: true, effect: 'merged into work 1' });
    expect(await workRows(pr.stub)).toMatchObject([
      { id: 1, event: 'pull_request.synchronize', head_sha: SHA_2, trusted: 1 },
      { id: 2, event: 'issue_comment.created', head_sha: null, trusted: 0 },
    ]);

    // Nor does it join a queued review command, or take one in.
    expect(await pr.send('issue_comment', pr.comment('@manki review'))).toEqual({ accepted: true, effect: 'merged into work 1' });
    expect(await pr.send('issue_comment', pr.outsiderComment('@manki review'))).toEqual({ accepted: true, effect: 'queued work 3' });

    const other = pullRequest();
    await other.send('issue_comment', other.outsiderComment('@manki review'));
    expect(await other.send('issue_comment', other.outsiderComment('@manki review'))).toEqual({ accepted: true, effect: 'queued work 2' });
    expect(await other.send('pull_request', other.push(SHA_1))).toEqual({ accepted: true, effect: 'queued work 3' });
    expect(await workRows(other.stub)).toMatchObject([
      { id: 1, event: 'issue_comment.created', head_sha: null, trusted: 0 },
      { id: 2, event: 'issue_comment.created', head_sha: null, trusted: 0 },
      { id: 3, event: 'pull_request.synchronize', head_sha: SHA_1, trusted: 1 },
    ]);
  });

  it('collapses the edits of one comment into its queued item', async () => {
    const pr = pullRequest();
    await pr.send('issue_comment', pr.comment('@manki explain'));
    expect(await pr.send('issue_comment', pr.comment('@manki explain this', 'edited'), 'd-edit-1')).toEqual({ accepted: true, effect: 'merged into work 1' });
    expect(await pr.send('issue_comment', pr.comment('@manki explain that', 'edited'), 'd-edit-2')).toEqual({ accepted: true, effect: 'merged into work 1' });
    // An edit that turns the comment into another kind of work, or that comes from someone else, queues on its own.
    expect(await pr.send('issue_comment', pr.comment('@manki review', 'edited'))).toEqual({ accepted: true, effect: 'queued work 2' });
    expect(await pr.send('issue_comment', pr.outsiderComment('@manki explain', 'edited'))).toEqual({ accepted: true, effect: 'queued work 3' });
    // An edit of a queued access command keeps the command it names now.
    const access = pullRequest();
    await access.send('issue_comment', access.comment('/manki allow @bob'));
    expect(await access.send('issue_comment', access.comment('/manki allow @carol', 'edited'))).toEqual({ accepted: true, effect: 'merged into work 1' });
    expect(await workRows(pr.stub)).toMatchObject([
      { id: 1, kind: 'comment', event: 'issue_comment.edited', delivery: 'd-edit-2', trusted: 1 },
      { id: 2, kind: 'review' },
      { id: 3, kind: 'comment', trusted: 0 },
    ]);
    expect(await workRows(access.stub)).toMatchObject([{ id: 1, kind: 'access', access: '{"command":"allow","login":"carol"}' }]);
  });

  it('refuses a body it has seen under another delivery id', async () => {
    const pr = pullRequest();
    const route = routeDelivery('pull_request', pr.push(SHA_1));
    if (route.type !== 'work') throw new Error('expected work');
    expect(await pr.stub.receive(key('d-1', 'body'), route)).toMatchObject({ accepted: true });
    expect(await pr.stub.receive(key('d-2', 'body'), route)).toEqual({ accepted: false, reason: 'duplicate delivery' });
    expect(await workRows(pr.stub)).toHaveLength(1);
  });

  it('restarts the age of a queued comment-triggered review on a push', async () => {
    stubGitHub(OPTED_IN);
    const pr = pullRequest();
    await pr.send('issue_comment', pr.comment('@manki review'));
    advanceClock(QUEUED_MAX_AGE_MS - MINUTE);
    await pr.send('pull_request', pr.push(SHA_2));
    advanceClock(2 * MINUTE);
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ event: 'issue_comment.created', head_sha: SHA_2, status: 'skipped' }]);
  });

  it('restarts the age of a queued review on every push', async () => {
    stubGitHub(OPTED_IN);
    const pr = pullRequest();
    await pr.send('pull_request', pr.push(SHA_1));
    advanceClock(QUEUED_MAX_AGE_MS - MINUTE);
    await pr.send('pull_request', pr.push(SHA_2));
    advanceClock(2 * MINUTE);
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ head_sha: SHA_2, status: 'skipped' }]);
  });

  it('drops queued work on a merge and queues the fix rate run', async () => {
    const pr = pullRequest();
    await pr.send('pull_request', pr.push(SHA_1));
    await pr.send('issue_comment', pr.comment('@manki explain'));
    expect(await pr.send('pull_request', pr.close(true))).toEqual({ accepted: true, effect: 'closed, dropped 2, queued work 3' });
    expect(await workRows(pr.stub)).toMatchObject([
      { status: 'dropped', note: 'pull request closed' },
      { status: 'dropped', note: 'pull request closed' },
      { kind: 'merged', event: 'pull_request.closed', status: 'queued' },
    ]);
  });

  it('drops queued work on a close without merge and queues nothing', async () => {
    const pr = pullRequest();
    await pr.send('pull_request', pr.push(SHA_1));
    expect(await pr.send('pull_request', pr.close(false))).toEqual({ accepted: true, effect: 'closed, dropped 1' });
    expect((await workRows(pr.stub)).map((row) => row.status)).toEqual(['dropped']);

    // Closing again after a reopen has nothing to drop, so it stores nothing, not even the delivery.
    const deliveries = () => runInDurableObject(pr.stub, (_instance, state) =>
      state.storage.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM deliveries').one().count);
    const stored = await deliveries();
    expect(await pr.send('pull_request', pr.close(false))).toEqual({ accepted: true, effect: 'closed, nothing queued' });
    expect(await deliveries()).toBe(stored);

    const unseen = pullRequest();
    expect(await unseen.send('pull_request', unseen.close(false))).toEqual({ accepted: true, effect: 'closed, nothing queued' });
    expect(await tableNames(unseen.stub)).toEqual([]);
  });
});

describe('PrCoordinator catch-up state', () => {
  const target = (number: number): Target => ({
    installationId: INSTALLATION_ID, repositoryId: REPOSITORY_ID, owner: 'manki-review', ownerId: OWNER_ID, repo: 'manki', defaultBranch: 'main', number,
  });

  it('reports a head as needed until a review of it is queued, and again once that review is dropped', async () => {
    const pr = pullRequest();
    expect(await pr.stub.catchUpState(SHA_1)).toBe('needed');
    await pr.send('issue_comment', pr.comment('@manki explain'));
    expect(await pr.stub.catchUpState(SHA_1)).toBe('needed');
    await pr.send('pull_request', pr.push(SHA_1));
    expect(await pr.stub.catchUpState(SHA_1)).toBe('pending');
    expect(await pr.stub.catchUpState(SHA_2)).toBe('needed');
    await pr.send('pull_request', pr.close(false));
    expect(await pr.stub.catchUpState(SHA_1)).toBe('needed');
  });

  it('reports a head as needed again when its review was skipped', async () => {
    stubGitHub(OPTED_IN);
    const pr = pullRequest();
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'skipped' }]);
    expect(await pr.stub.catchUpState(SHA_1)).toBe('needed');
  });

  it('stores a catch-up like a delivery and refuses the same head again', async () => {
    const pr = pullRequest();
    expect(await pr.stub.catchUp(target(pr.number), SHA_1)).toEqual({ accepted: true, effect: 'queued work 1' });
    const deliveries = await runInDurableObject(pr.stub, (_instance, state) =>
      state.storage.sql.exec<{ id: string; received_at: number }>('SELECT id, received_at FROM deliveries').toArray());
    expect(deliveries).toEqual([{ id: `catch-up-${SHA_1.slice(0, 12)}`, received_at: Date.now() }]);
    expect(await pr.stub.catchUp(target(pr.number), SHA_1)).toEqual({ accepted: false, reason: 'head already handled' });
  });

  it('marks a bot head as handled, queues its push and refuses the same delivery twice', async () => {
    const pr = pullRequest();
    expect(await pr.send('pull_request', pr.botPush(SHA_1), 'd-bot')).toEqual({ accepted: true, effect: 'queued work 1' });
    expect(await pr.send('pull_request', pr.botPush(SHA_1), 'd-bot')).toEqual({ accepted: false, reason: 'duplicate delivery' });
    expect(await workRows(pr.stub)).toMatchObject([{ lane: 'state', kind: 'bot_push', head_sha: SHA_1, sender: 'dependabot[bot]', status: 'queued' }]);
    expect(await pr.stub.catchUpState(SHA_1)).toBe('handled');
    expect(await runInDurableObject(pr.stub, (_instance, state) => state.storage.getAlarm())).toBe(Date.now());
  });
});

describe('PrCoordinator.alarm', () => {
  it('logs what it would dispatch, one item per lane, and marks it skipped', async () => {
    const mints: unknown[] = [];
    stubGitHub({
      api: {
        ...OPTED_IN.api,
        [`POST /app/installations/${INSTALLATION_ID}/access_tokens`]: async (request) => {
          mints.push(await request.json());
          return Response.json({ token: 'ghs_repo' }, { status: 201 });
        },
      },
    });
    const pr = pullRequest();
    await pr.send('pull_request', pr.push(SHA_1), 'd-push');
    await pr.send('pull_request_review', pr.review());
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await pr.send('issue_comment', pr.comment('@manki help'));

    // A help answer is no run, but it writes to the PR, so it is held back too. `stubGitHub` refuses any other call.
    expect(await runDurableObjectAlarm(pr.stub)).toBe(true);
    expect((await workRows(pr.stub)).map((row) => `${row.kind}:${row.status}`)).toEqual(['review:skipped', 'review_state:queued', 'comment:skipped', 'help:skipped']);
    expect(logged(log, 'coordinator_would_dispatch')).toEqual([
      expect.objectContaining({ work_id: 1, lane: 'state', kind: 'review', event: 'pull_request.synchronize', head_sha: SHA_1, delivery: 'd-push', opted_in: true }),
      expect.objectContaining({ work_id: 3, lane: 'chat', kind: 'comment', event: 'issue_comment.created', object_id: 1001, sender: 'alice' }),
      expect.objectContaining({ work_id: 4, lane: 'help', kind: 'help' }),
    ]);

    expect(mints).toEqual([{ permissions: { contents: 'read', metadata: 'read' }, repository_ids: [REPOSITORY_ID] }]);

    expect(await runDurableObjectAlarm(pr.stub)).toBe(true);
    expect((await workRows(pr.stub)).map((row) => row.status)).toEqual(['skipped', 'skipped', 'skipped', 'skipped']);
  });

  it('logs the reason a repository is not opted in', async () => {
    stubGitHub({ api: { 'POST /graphql': workflowsReply({ 'manki.yml': EVENT_WORKFLOW_YAML, 'manki-dispatch.yml': DISPATCH_WORKFLOW_YAML }) } });
    const pr = pullRequest();
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(logged(log, 'coordinator_would_dispatch')).toMatchObject([
      { opted_in: false, opt_in_reason: 'event-driven Manki workflow manki.yml is next to manki-dispatch.yml' },
    ]);
  });

  it('reads the opt-in at most once per TTL', async () => {
    const requests = stubGitHub(OPTED_IN);
    const pr = pullRequest();
    const graphqlCalls = () => apiRequests(requests).filter((request) => request.url.endsWith('/graphql')).length;

    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    expect(graphqlCalls()).toBe(1);

    advanceClock(OPT_IN_TTL_MS);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    expect(graphqlCalls()).toBe(2);
  });

  it('counts a refused token as not opted in', async () => {
    stubGitHub({ accessToken: { status: 422, body: { message: 'permissions not granted' } } });
    const pr = pullRequest();
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(logged(log, 'coordinator_would_dispatch')).toMatchObject([{ opted_in: false, opt_in_reason: 'token mint refused with 422' }]);
  });

  it('retries a start that keeps failing with a growing backoff, capped at 16 minutes', async () => {
    stubGitHub({ api: { 'POST /graphql': { status: 502, body: {} } } });
    const pr = pullRequest();
    await pr.send('pull_request', pr.push(SHA_1));
    const waits: number[] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      await runDurableObjectAlarm(pr.stub);
      const alarm = await runInDurableObject(pr.stub, (_instance, state) => state.storage.getAlarm());
      waits.push((alarm! - Date.now()) / MINUTE);
      advanceClock(alarm! - Date.now());
    }
    expect(waits).toEqual([2, 4, 8, 16, 16]);
    expect(logged(log, 'coordinator_start_error')[0]).toMatchObject({ work_id: 1, error: 'Error: GraphQL request failed with 502' });

    stubGitHub(OPTED_IN);
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'skipped' }]);
  });

  it('upgrades the tables of an older object on its first alarm', async () => {
    stubGitHub(OPTED_IN);
    const pr = pullRequest();
    // The state an object left by the first schema version, before this instance touched it.
    await runInDurableObject(pr.stub, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      sql.exec(MIGRATIONS[0]);
      sql.exec(`INSERT INTO meta (key, value) VALUES ('schema_version', '1')`);
      sql.exec(`INSERT INTO deliveries (id, received_at) VALUES ('d-old', ?)`, Date.now());
      sql.exec(
        `INSERT INTO meta (key, value) VALUES ('target', ?)`,
        JSON.stringify({ installationId: 987, repositoryId: REPOSITORY_ID, owner: 'manki-review', repo: 'manki', defaultBranch: 'main', number: pr.number }),
      );
      sql.exec(
        `INSERT INTO work (lane, kind, event, head_sha, object_id, sender, delivery, enqueued_at, status)
         VALUES ('chat', 'comment', 'issue_comment.created', NULL, 1001, 'alice', 'd-old', ?, 'queued')`,
        Date.now(),
      );
    });
    expect(await runDurableObjectAlarm(pr.stub)).toBe(false);
    await runInDurableObject(pr.stub, (_instance, state) => state.storage.setAlarm(Date.now()));
    await runDurableObjectAlarm(pr.stub);
    expect(logged(log, 'coordinator_lane_error')).toEqual([]);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'skipped', errors: 0 }]);
  });

  it('starts nothing else in a lane while its oldest item waits to retry a failed start, which a newer push merges into', async () => {
    stubGitHub({ api: { 'POST /graphql': { status: 502, body: {} } } });
    const pr = pullRequest();
    await pr.send('pull_request', pr.push(SHA_1));
    await pr.send('pull_request_review', pr.review());
    await runDurableObjectAlarm(pr.stub);
    advanceClock(30_000);
    await runDurableObjectAlarm(pr.stub);
    expect((await workRows(pr.stub)).map((row) => [row.kind, row.status])).toEqual([['review', 'queued'], ['review_state', 'queued']]);

    await pr.send('pull_request', pr.push(SHA_2));
    expect(await workRows(pr.stub)).toMatchObject([{ kind: 'review', head_sha: SHA_2, errors: 1 }, { kind: 'review_state' }]);
  });

  it('drops an item that a close lands on while the alarm waits for GitHub', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    stubGitHub({
      api: {
        'POST /graphql': async () => {
          await held;
          return Response.json(workflowsReply({ 'manki-dispatch.yml': DISPATCH_WORKFLOW_YAML }).body);
        },
      },
    });
    const pr = pullRequest();
    await pr.send('issue_comment', pr.comment('@manki explain'));
    const alarm = runDurableObjectAlarm(pr.stub);
    await vi.waitFor(async () => expect((await workRows(pr.stub))[0].status).toBe('dispatching'));
    expect(await pr.send('pull_request', pr.close(false))).toEqual({ accepted: true, effect: 'closed, dropped 1' });
    release();
    await alarm;
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'dropped', note: 'pull request closed' }]);
    expect(logged(log, 'coordinator_would_dispatch')).toEqual([]);
  });

  it('deletes finished items after a week', async () => {
    stubGitHub(OPTED_IN);
    const pr = pullRequest();
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    advanceClock(FINISHED_RETENTION_MS - MINUTE);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    advanceClock(2 * MINUTE);
    await runDurableObjectAlarm(pr.stub);
    expect((await workRows(pr.stub)).map((row) => row.id)).toEqual([2]);
  });

  it('drops work that stayed queued for more than a day', async () => {
    stubGitHub(OPTED_IN);
    const pr = pullRequest();
    await pr.send('issue_comment', pr.comment('@manki explain'));
    advanceClock(QUEUED_MAX_AGE_MS + 1);
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'dropped', note: 'queued too long' }]);
    expect(logged(log, 'coordinator_would_dispatch')).toEqual([]);
  });

  it('deletes its storage a week after the PR closed, or after its last delivery when it stays open', async () => {
    stubGitHub(OPTED_IN);
    const alarm = (stub: DurableObjectStub) => runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    const open = pullRequest();
    await open.send('pull_request', open.push(SHA_1));
    await runDurableObjectAlarm(open.stub);
    expect(await alarm(open.stub)).toBe(Date.now() + IDLE_RETENTION_MS);

    // A close with nothing queued writes only its time, once.
    const closed = pullRequest();
    await closed.send('pull_request', closed.push(SHA_1));
    await runDurableObjectAlarm(closed.stub);
    advanceClock(DAY);
    expect(await closed.send('pull_request', closed.close(false))).toEqual({ accepted: true, effect: 'closed, nothing queued' });
    const closedAt = Date.now();
    expect(await alarm(closed.stub)).toBe(closedAt + DELIVERY_RETENTION_MS);
    advanceClock(MINUTE);
    await closed.send('pull_request', closed.close(false));
    expect(await alarm(closed.stub)).toBe(closedAt + DELIVERY_RETENTION_MS);

    advanceClock(DELIVERY_RETENTION_MS);
    await runDurableObjectAlarm(closed.stub);
    expect(await tableNames(closed.stub)).toEqual([]);
    expect(await alarm(closed.stub)).toBeNull();
    await runDurableObjectAlarm(open.stub);
    expect(await tableNames(open.stub)).not.toEqual([]);

    advanceClock(IDLE_RETENTION_MS);
    await runDurableObjectAlarm(open.stub);
    expect(await tableNames(open.stub)).toEqual([]);
    expect(logged(log, 'coordinator_deleted')).toHaveLength(2);

    // The same instance keeps working after the cleanup.
    expect(await open.send('pull_request', open.push(SHA_2))).toEqual({ accepted: true, effect: 'queued work 1' });

    // Work queued after the close, as on a reopened PR, counts it as open again.
    const reopened = pullRequest();
    await reopened.send('pull_request', reopened.push(SHA_1));
    await reopened.send('pull_request', reopened.close(false));
    await runDurableObjectAlarm(reopened.stub);
    expect(await alarm(reopened.stub)).toBe(Date.now() + DELIVERY_RETENTION_MS);
    advanceClock(DAY);
    await reopened.send('issue_comment', reopened.comment('@manki explain'));
    expect(await alarm(reopened.stub)).toBe(Date.now());
    await runDurableObjectAlarm(reopened.stub);
    expect(await alarm(reopened.stub)).toBe(Date.now() + IDLE_RETENTION_MS);

    // So does a reopen alone, which queues no work. A redelivered close does not mark the PR closed again.
    const quiet = pullRequest();
    await quiet.send('pull_request', quiet.push(SHA_1), 'd-quiet');
    await quiet.send('pull_request', quiet.close(false), 'd-close');
    await runDurableObjectAlarm(quiet.stub);
    advanceClock(DAY);
    const reopenedAt = Date.now();
    const reopen = (pr: ReturnType<typeof pullRequest>) =>
      postWebhook({ event: 'pull_request', payload: pullRequestEvent('reopened', { number: pr.number, updated_at: new Date().toISOString() }) });
    expect((await reopen(quiet)).status).toBe(202);
    expect(await workRows(quiet.stub)).toMatchObject([{ status: 'dropped' }]);
    expect(logged(log, 'coordinator_reopened')).toHaveLength(1);
    expect(await alarm(quiet.stub)).toBe(reopenedAt + IDLE_RETENTION_MS);
    expect(await quiet.send('pull_request', quiet.close(false), 'd-close')).toEqual({ accepted: false, reason: 'duplicate delivery' });

    // Once the close's delivery id is forgotten, its time still shows it came before the reopen. A merge never does.
    const closeAt = (pr: ReturnType<typeof pullRequest>, at: number, merged = false) =>
      pullRequestEvent('closed', { number: pr.number, merged, closed_at: new Date(at).toISOString() });
    advanceClock(DELIVERY_RETENTION_MS);
    expect(await quiet.send('pull_request', closeAt(quiet, reopenedAt - DAY), 'd-close')).toEqual({ accepted: false, reason: 'close older than the open PR' });
    expect(await alarm(quiet.stub)).toBe(reopenedAt + IDLE_RETENTION_MS);
    expect(await quiet.send('pull_request', closeAt(quiet, reopenedAt - DAY, true))).toMatchObject({ accepted: true, effect: expect.stringContaining('queued') });

    // A close that stored nothing is refused after the reopen too, which records its time on a PR without state.
    const late = pullRequest();
    const lateClose = Date.now() - MINUTE;
    expect(await late.send('pull_request', closeAt(late, lateClose))).toEqual({ accepted: true, effect: 'closed, nothing queued' });
    expect(await tableNames(late.stub)).toEqual([]);
    expect((await reopen(late)).status).toBe(202);
    await late.send('pull_request', late.push(SHA_1));
    expect(await late.send('pull_request', closeAt(late, lateClose))).toEqual({ accepted: false, reason: 'close older than the open PR' });
    // A later close still counts.
    advanceClock(MINUTE);
    expect(await late.send('pull_request', closeAt(late, Date.now()))).toMatchObject({ accepted: true });
  });
});

type Reply = number | { status: number; headers?: Record<string, string>; body?: string };

/** The status, headers and body a `Reply` answers with. */
function replyParts(reply: Reply): { status: number; headers: Record<string, string>; body: string } {
  return typeof reply === 'number'
    ? { status: reply, headers: {}, body: '{"message":"no"}' }
    : { headers: {}, body: '{"message":"no"}', ...reply };
}

const SECONDARY_RATE_LIMIT: Reply = {
  status: 403,
  body: '{"message":"You have exceeded a secondary rate limit. Please wait a few minutes before you try again."}',
};

interface FakeRun {
  status: string;
  conclusion?: string | null;
  run_started_at?: string;
  event?: string;
  display_title?: string;
  actor?: { login: string };
}

/** A GitHub that the dispatch path talks to, with state a test can change between alarms. */
function fakeGitHub(number: number) {
  const repo = `/repos/${OWNER}/${REPO}`;
  const state = {
    head: SHA_1,
    prState: 'open',
    draft: false,
    labels: [] as string[],
    author: 'octocat',
    authorId: 1,
    authorType: 'User',
    headRef: 'feature',
    headRepositoryId: REPOSITORY_ID,
    baseRef: 'main',
    /** What GitHub says of the PR's mergeability on each read, the last value repeating. Null while it is not computed. */
    mergeable: [true] as Array<boolean | null>,
    mergeableState: 'clean',
    /** The comments a PATCH finds deleted. */
    deletedComments: new Set<number>(),
    /**
     * The pull requests GitHub lists for a commit beside this one: open, with that commit as their head and in this
     * repository unless they say otherwise. `listsOwnPull` is whether the list names this one.
     */
    otherPulls: [] as Array<{ number: number; state?: string; head?: string; repositoryId?: number }>,
    listsOwnPull: true,
    pullListStatus: 200,
    /** What the list returns in place of the pull requests: a string as the raw reply, anything else as JSON. */
    pullListBody: undefined as unknown,
    /** The comments the Worker deleted. */
    deletes: [] as number[],
    /** The commits whose pull requests were listed. */
    pullLists: [] as string[],
    /** The base branch's `.manki.yml`, or null when it has none. */
    config: null as string | null,
    /** The `.manki.yml` of a branch that differs from `config`, by ref. */
    configAt: {} as Record<string, string | null>,
    /** The raw answer for `.manki.yml` by ref, such as a directory's listing, in place of a file. */
    configReplyAt: {} as Record<string, unknown>,
    configStatus: 200,
    /** The refs `.manki.yml` was read at, and the completed check runs created. */
    configReads: [] as string[],
    checkRuns: [] as Array<Record<string, unknown>>,
    checkRunStatus: 201,
    /** The checks the Worker created as queued, with the status and report they have now. The first gets id 500. */
    waitingChecks: [] as Array<{
      id: number; head_sha: string; status: string; external_id: string; conclusion?: string; output: { title: string; summary: string };
    }>,
    /** Whether GitHub creates a waiting check and its reply is lost, so the create answers 502. */
    checkRunReplyLost: false,
    /** The status the next reads or edits of a waiting check answer with, in order. Afterwards 200. */
    waitingCheckStatuses: [] as number[],
    /** Whether the repository is private, so GitHub shows the PR only to a token minted with `pull_requests`. */
    privateRepository: false,
    /** The status a list of a commit's `Manki` checks answers with. */
    checkListStatus: 200,
    /** Runs while a check-run creation is in flight, before GitHub answers it. */
    onCheckRun: null as (() => void) | null,
    /** Replies the next dispatches get, in order. Afterwards 200 with a new run id. */
    dispatchStatuses: [] as Reply[],
    /** Statuses the next cancels answer with, in order. Afterwards 202. */
    cancelStatuses: [] as number[],
    listRunsStatus: 200,
    runReadStatus: 200,
    refuseActionsWrite: false,
    runs: new Map<number, FakeRun | null>(),
    listedRuns: [] as Array<{ id: number; display_title: string; created_at: string; actor: { login: string } }>,
    nextRunId: 9000,
    mints: [] as Array<{ permissions: Record<string, string>; repository_ids: number[] }>,
    dispatches: [] as Array<{ ref: string; inputs: Record<string, string>; return_run_details: boolean }>,
    cancels: [] as number[],
    graphqlCalls: 0,
    /** The repository `GET /repositories/<id>` names, and its status. */
    repository: { name: REPO, owner: { login: OWNER, id: OWNER_ID }, default_branch: 'main' },
    /** Failures the next mints for a permission get, in order: a status, a status with headers, or a network error. */
    mintFailures: [] as Array<{ permission: string; reply: Reply | 'network' }>,
    graphqlVariables: [] as Array<Record<string, string>>,
    repositoryStatus: 200,
    repositoryReads: 0,
    /** The eyes reactions added, as `<issues or pulls>/<comment id>`, and the status each kind gets. */
    reactions: [] as string[],
    reactionStatus: { issues: 201, pulls: 201 } as Record<string, number>,
    /** The thumbs-up reactions added, as for `reactions`, and the comments posted on the PR. */
    thumbsUp: [] as string[],
    comments: [] as string[],
    commentStatus: 201,
    /** Each login's role on the repository, which GitHub reports as the permission `write` for `maintain`. Anyone else reads as `read`. */
    permissions: {} as Record<string, string>,
    permissionReads: [] as string[],
    /** The accounts `GET /users/<login>` and `GET /user/<id>` find, by login. A missing `type` is a person's. */
    accounts: {} as Record<string, { id: number; type?: string }>,
    /** Manki's comments by id, which a revert reads and edits, the author of any comment not Manki's, and the status of the GraphQL list. */
    issueComments: new Map<number, string>(),
    commentAuthors: new Map<number, string>(),
    /** The review comments a reply answers, by id, and the status of their read. Any other id reads as a person's comment. */
    reviewComments: new Map<number, { user?: { login: string }; body?: string; in_reply_to_id?: number }>(),
    reviewCommentStatus: 200,
    reviewCommentReads: [] as number[],
    /** The bodies of Manki's reviews by id, which an edit of a ticked box reads and writes. */
    reviews: new Map<number, string>(),
    /** When a comment was posted, by default at the request. */
    commentCreated: new Map<number, string>(),
    commentListStatus: 200,
    /** The in-progress `Manki` checks, which the App created unless they name another app, and the edits made to checks. */
    openChecks: [] as Array<{ id: number; head_sha: string; app_id?: number }>,
    /** The heads that hold a completed `Manki` check of an earlier review. */
    reviewedHeads: [] as string[],
    checkEdits: [] as Array<{ id: number; body: Record<string, unknown> }>,
    /** The workflow files on the default branch, and the file each dispatch named. */
    workflows: { 'manki-dispatch.yml': DISPATCH_WORKFLOW_YAML } as Record<string, string>,
    dispatchedWorkflows: [] as string[],
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    if (route === `POST /app/installations/${INSTALLATION_ID}/access_tokens`) {
      const body = await request.json() as (typeof state.mints)[number];
      state.mints.push(body);
      const failure = state.mintFailures.findIndex((entry) => Object.hasOwn(body.permissions, entry.permission));
      if (failure >= 0) {
        const [{ reply }] = state.mintFailures.splice(failure, 1);
        if (reply === 'network') throw new TypeError('Network connection lost');
        const { status, headers, body: text } = replyParts(reply);
        return new Response(text, { status, headers });
      }
      if (state.refuseActionsWrite && body.permissions.actions === 'write') {
        return Response.json({ message: 'The permissions requested are not granted to this installation.' }, { status: 422 });
      }
      const token = state.privateRepository ? `ghs_${Object.keys(body.permissions).sort().join('_')}` : 'ghs_repo';
      return Response.json({ token, expires_at: '2030-01-01T01:00:00Z', permissions: body.permissions }, { status: 201 });
    }
    if (route === `GET ${repo}/installation`) {
      return Response.json({ id: INSTALLATION_ID, permissions: { actions: 'write', contents: 'write', issues: 'write', metadata: 'read', pull_requests: 'write' } });
    }
    if (route === `GET /repositories/${REPOSITORY_ID}`) {
      state.repositoryReads++;
      return Response.json(state.repository, { status: state.repositoryStatus });
    }
    if (route === 'POST /graphql') {
      const { query, variables } = await request.json() as { query: string; variables: Record<string, string> };
      if (query.includes('comments(last: 100)')) {
        if (state.commentListStatus !== 200) return Response.json({ message: 'no' }, { status: state.commentListStatus });
        const nodes = [...state.issueComments.keys()].sort((a, b) => a - b).slice(-100).map((id) => ({
          fullDatabaseId: String(id),
          createdAt: state.commentCreated.get(id) ?? new Date().toISOString(),
          author: { login: (state.commentAuthors.get(id) ?? 'manki-review[bot]').replace(/\[bot\]$/, '') },
        }));
        return Response.json({ data: { repository: { pullRequest: { comments: { nodes } } } } });
      }
      state.graphqlCalls++;
      state.graphqlVariables.push(variables);
      return Response.json(workflowsReply(state.workflows).body);
    }
    if (route === `GET ${repo}/pulls/${number}`) {
      if (state.privateRepository && !request.headers.get('Authorization')?.includes('pull_requests')) {
        return Response.json({ message: 'Resource not accessible by integration' }, { status: 403 });
      }
      return Response.json({
        state: state.prState,
        draft: state.draft,
        labels: state.labels.map((name) => ({ name })),
        user: { login: state.author, id: state.authorId, type: state.authorType },
        head: { sha: state.head, ref: state.headRef, repo: { id: state.headRepositoryId } },
        base: { ref: state.baseRef },
        html_url: `https://github.com/${OWNER}/${REPO}/pull/${number}`,
        mergeable: state.mergeable.length > 1 ? state.mergeable.shift() : state.mergeable[0],
        mergeable_state: state.mergeableState,
      });
    }
    const headPulls = route.match(new RegExp(`^GET ${repo}/commits/([0-9a-f]+)/pulls$`));
    if (headPulls) {
      state.pullLists.push(headPulls[1]);
      if (state.pullListStatus === 0) throw new Error('connection lost');
      if (state.pullListStatus !== 200) return Response.json({ message: 'no' }, { status: state.pullListStatus });
      if (typeof state.pullListBody === 'string') return new Response(state.pullListBody);
      if (state.pullListBody !== undefined) return Response.json(state.pullListBody);
      const own = { number, state: state.prState, head: { sha: state.head, repo: { id: state.headRepositoryId } } };
      return Response.json([...(state.listsOwnPull ? [own] : []), ...state.otherPulls.map((pull) => ({
        number: pull.number, state: pull.state ?? 'open', head: { sha: pull.head ?? headPulls[1], repo: { id: pull.repositoryId ?? REPOSITORY_ID } },
      }))]);
    }
    if (route === `GET ${repo}/contents/.manki.yml`) {
      state.configReads.push(url.searchParams.get('ref') ?? '');
      if (state.configStatus !== 200) return Response.json({ message: 'no' }, { status: state.configStatus });
      const ref = url.searchParams.get('ref') ?? '';
      if (Object.hasOwn(state.configReplyAt, ref)) return Response.json(state.configReplyAt[ref]);
      const config = Object.hasOwn(state.configAt, ref) ? state.configAt[ref] : state.config;
      if (config === null) return Response.json({ message: 'Not Found' }, { status: 404 });
      const content = btoa(String.fromCharCode(...new TextEncoder().encode(config)));
      return Response.json({ type: 'file', encoding: 'base64', size: config.length, content });
    }
    if (route === `POST ${repo}/check-runs`) {
      state.onCheckRun?.();
      if (state.checkRunStatus !== 201) return Response.json({ message: 'no' }, { status: state.checkRunStatus });
      const created = await request.json() as Record<string, unknown>;
      if (created.status === 'queued') {
        const { name: _name, ...waiting } = created as (typeof state.waitingChecks)[number] & { name: string };
        state.waitingChecks.push({ ...waiting, id: 500 + state.waitingChecks.length });
        if (state.checkRunReplyLost) return Response.json({ message: 'no' }, { status: 502 });
        return Response.json({ id: state.waitingChecks.at(-1)!.id }, { status: 201 });
      }
      state.checkRuns.push(created);
      return Response.json({ id: 1 }, { status: 201 });
    }
    const dispatched = route.match(new RegExp(`^POST ${repo}/actions/workflows/([^/]+)/dispatches$`));
    if (dispatched) {
      state.dispatchedWorkflows.push(dispatched[1]);
      if (!Object.hasOwn(state.workflows, dispatched[1])) return Response.json({ message: 'Not Found' }, { status: 404 });
      state.dispatches.push(await request.json() as (typeof state.dispatches)[number]);
      const next = state.dispatchStatuses.shift() ?? 200;
      const { status, headers, body: text } = replyParts(next);
      if (status === 204) return new Response(null, { status });
      if (status !== 200) return new Response(text, { status, headers });
      const id = state.nextRunId++;
      const { inputs } = state.dispatches.at(-1)!;
      const display_title = `Manki ${inputs.event}.${inputs.action} on #${inputs.pr} (${inputs.delivery_id})`;
      state.runs.set(id, { status: 'queued', event: 'workflow_dispatch', display_title, actor: { login: 'manki-review[bot]' } });
      return Response.json({ workflow_run_id: id, run_url: `https://api.github.com${repo}/actions/runs/${id}`, html_url: 'https://github.com' });
    }
    if (route === `GET ${repo}/actions/workflows/manki-dispatch.yml/runs`) {
      if (state.listRunsStatus !== 200) return Response.json({ message: 'no' }, { status: state.listRunsStatus });
      return Response.json({ total_count: state.listedRuns.length, workflow_runs: state.listedRuns });
    }
    const issueComment = url.pathname.match(new RegExp(`^${repo}/issues/comments/(\\d+)$`));
    if (issueComment && request.method === 'GET') {
      const id = Number(issueComment[1]);
      const created_at = state.commentCreated.get(id) ?? new Date().toISOString();
      return Response.json({ body: state.issueComments.get(id), created_at, user: { login: state.commentAuthors.get(id) ?? 'manki-review[bot]' } });
    }
    if (issueComment && request.method === 'PATCH' && state.deletedComments.has(Number(issueComment[1]))) {
      return Response.json({ message: 'Not Found' }, { status: 404 });
    }
    if (issueComment && request.method === 'PATCH') {
      state.issueComments.set(Number(issueComment[1]), ((await request.json()) as { body: string }).body);
      return Response.json({});
    }
    if (issueComment && request.method === 'DELETE') {
      state.deletes.push(Number(issueComment[1]));
      return new Response(null, { status: 204 });
    }
    const checksOf = url.pathname.match(new RegExp(`^${repo}/commits/([0-9a-f]+)/check-runs$`));
    if (checksOf && request.method === 'GET' && url.searchParams.get('check_name') === 'Manki') {
      if (state.checkListStatus !== 200) return Response.json({ message: 'no' }, { status: state.checkListStatus });
      const app = url.searchParams.get('app_id');
      const open = state.openChecks.filter((check) => check.head_sha === checksOf[1] && (app === null || String(check.app_id ?? APP_ID) === app));
      if (url.searchParams.get('status') === 'in_progress') return Response.json({ check_runs: open });
      // With `filter=all`, every check of the head: the Worker's reports, its waiting checks and the Action's open ones.
      const waiting = state.waitingChecks.filter((check) => check.head_sha === checksOf[1]);
      const all = state.checkRuns.filter((check) => check.head_sha === checksOf[1]).length + waiting.length + open.length
        + state.reviewedHeads.filter((head) => head === checksOf[1]).length;
      return Response.json({ total_count: all, check_runs: waiting.map(({ id, external_id, status }) => ({ id, external_id, status })) });
    }
    const check = url.pathname.match(new RegExp(`^${repo}/check-runs/(\\d+)$`));
    const waiting = check && state.waitingChecks.find((entry) => entry.id === Number(check[1]));
    if (waiting && state.waitingCheckStatuses.length > 0) return Response.json({ message: 'no' }, { status: state.waitingCheckStatuses.shift() });
    if (waiting && request.method === 'GET') return Response.json(waiting);
    if (waiting && request.method === 'PATCH') {
      Object.assign(waiting, await request.json());
      return Response.json({});
    }
    if (check && request.method === 'PATCH') {
      state.checkEdits.push({ id: Number(check[1]), body: await request.json() as Record<string, unknown> });
      state.openChecks = state.openChecks.filter((open) => open.id !== Number(check[1]));
      return Response.json({});
    }
    const reviewComment = url.pathname.match(new RegExp(`^${repo}/pulls/comments/(\\d+)$`));
    if (reviewComment && request.method === 'GET') {
      const id = Number(reviewComment[1]);
      state.reviewCommentReads.push(id);
      return Response.json(state.reviewComments.get(id) ?? { user: { login: 'bob' }, body: 'Why not a map?' }, { status: state.reviewCommentStatus });
    }
    if (reviewComment && request.method === 'PATCH') {
      const id = Number(reviewComment[1]);
      state.reviewComments.set(id, { ...state.reviewComments.get(id), body: ((await request.json()) as { body: string }).body });
      return Response.json({});
    }
    const review = url.pathname.match(new RegExp(`^${repo}/pulls/${number}/reviews/(\\d+)$`));
    if (review && request.method === 'GET') return Response.json({ body: state.reviews.get(Number(review[1])) });
    if (review && request.method === 'PUT') {
      state.reviews.set(Number(review[1]), ((await request.json()) as { body: string }).body);
      return Response.json({});
    }
    const reaction = url.pathname.match(new RegExp(`^${repo}/(issues|pulls)/comments/(\\d+)/reactions$`));
    if (reaction && request.method === 'POST') {
      const { content } = await request.json() as { content: string };
      (content === 'eyes' ? state.reactions : state.thumbsUp).push(`${reaction[1]}/${reaction[2]}`);
      return Response.json({ content }, { status: state.reactionStatus[reaction[1]] });
    }
    if (route === `POST ${repo}/issues/${number}/comments`) {
      state.comments.push(((await request.json()) as { body: string }).body);
      if (state.commentStatus === 0) throw new Error('connection lost');
      return Response.json({ id: 5005 }, { status: state.commentStatus });
    }
    const permission = url.pathname.match(new RegExp(`^${repo}/collaborators/([^/]+)/permission$`));
    if (permission && request.method === 'GET') {
      state.permissionReads.push(permission[1]);
      const role = state.permissions[permission[1]] ?? 'read';
      return Response.json({ permission: role === 'maintain' ? 'write' : role, role_name: role });
    }
    const account = url.pathname.match(/^\/(users|user)\/([^/]+)$/);
    if (account && request.method === 'GET') {
      const found = Object.entries(state.accounts).find(([login, { id }]) => (account[1] === 'user' ? String(id) === account[2] : login === account[2].toLowerCase()));
      if (!found) return Response.json({ message: 'Not Found' }, { status: 404 });
      return Response.json({ login: found[0], id: found[1].id, type: found[1].type ?? 'User' });
    }
    const run = url.pathname.match(new RegExp(`^${repo}/actions/runs/(\\d+)(/cancel)?$`));
    if (run && request.method === 'POST' && run[2]) {
      state.cancels.push(Number(run[1]));
      return new Response(null, { status: state.cancelStatuses.shift() ?? 202 });
    }
    if (run && request.method === 'GET') {
      if (state.runReadStatus !== 200) return Response.json({ message: 'no' }, { status: state.runReadStatus });
      const found = state.runs.get(Number(run[1]));
      return found ? Response.json(found) : Response.json({ message: 'Not Found' }, { status: 404 });
    }
    if (route === `GET ${repo}/installation`) return Response.json({ id: INSTALLATION_ID, permissions: { metadata: 'read' } });
    if (request.url === JWKS_URL) return Response.json(OIDC_JWKS);
    throw new Error(`Unexpected fetch: ${route}`);
  });
  return state;
}

describe('PrCoordinator dispatch', () => {
  beforeEach(async () => {
    setDispatchEnabled(true);
    setWaitingCheckEnabled(true);
    await setTakesOverCheck(REPOSITORY_ID, true);
  });

  it('dispatches the oldest item of each lane with the inputs Manki reads', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('pull_request', pr.push(SHA_1), 'd-push');
    await pr.send('pull_request_review', pr.review());
    await pr.send('issue_comment', pr.comment('@manki explain'), 'd-explain');

    await runDurableObjectAlarm(pr.stub);
    // The two lanes dispatch concurrently, so their order is not fixed.
    expect(github.dispatches).toHaveLength(2);
    expect(github.dispatches).toEqual(expect.arrayContaining([
      { ref: 'main', return_run_details: true, inputs: { event: 'pull_request', action: 'synchronize', pr: String(pr.number), head_sha: SHA_1, delivery_id: 'd-push' } },
      { ref: 'main', return_run_details: true, inputs: { event: 'issue_comment', action: 'created', pr: String(pr.number), comment_id: '1001', delivery_id: 'd-explain' } },
    ]));
    expect((await workRows(pr.stub)).map((row) => [row.kind, row.status, row.run_id !== null])).toEqual([
      ['review', 'running', true], ['review_state', 'queued', false], ['comment', 'running', true],
    ]);
    expect(logged(log, 'coordinator_dispatched')).toHaveLength(2);
  });

  it('mints actions: write only for the dispatch, each token scoped to the repository', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(github.mints).toEqual([
      { permissions: { contents: 'read', metadata: 'read' }, repository_ids: [REPOSITORY_ID] },
      { permissions: { pull_requests: 'read' }, repository_ids: [REPOSITORY_ID] },
      { permissions: { actions: 'write' }, repository_ids: [REPOSITORY_ID] },
      { permissions: { checks: 'write' }, repository_ids: [REPOSITORY_ID] },
    ]);
    const audit = { msg: 'token_minted', purpose: 'coordinator', repository: `${OWNER}/${REPO}`, repository_id: REPOSITORY_ID, installation_id: INSTALLATION_ID };
    expect(logged(log, 'token_minted')).toEqual(github.mints.map(({ permissions }) => ({ ...audit, permissions })));
    expect(log.mock.calls.flat().join('\n')).not.toContain('ghs_repo');
  });

  it('reacts to a queued command and to a reply in a Manki thread at once, with a token for that kind of comment alone', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.reviewComments.set(1, MANKI_THREAD);
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    github.mints = [];

    await pr.send('issue_comment', pr.comment('@manki review'));
    await pr.send('issue_comment', pr.comment('@manki review this', 'edited'));
    await pr.send('pull_request_review_comment', reviewCommentEvent('@manki is this safe?', {}, 'created', { number: pr.number }));
    // The review of the push still runs, and the reply names no command.
    await pr.send('pull_request_review_comment', pr.reply('Fixed', { id: 1002 }));
    await runDurableObjectAlarm(pr.stub);

    expect(github.reactions).toEqual(['issues/1001', 'pulls/1001', 'pulls/1002']);
    // Only the plain reply reads the comment it answers, with the token its reaction takes.
    expect(github.reviewCommentReads).toEqual([1]);
    expect(github.mints).toEqual([
      { permissions: { issues: 'write', pull_requests: 'write' }, repository_ids: [REPOSITORY_ID] },
      { permissions: { pull_requests: 'write' }, repository_ids: [REPOSITORY_ID] },
    ]);
    expect(github.dispatches).toHaveLength(1);
    expect((await workRows(pr.stub)).map((row) => row.status)).toEqual(['running', 'queued', 'queued', 'queued']);

    await runDurableObjectAlarm(pr.stub);
    expect(github.reactions).toHaveLength(3);
  });

  it('reacts to as many comments as one alarm\'s budget allows, dispatches meanwhile, and leaves the rest to later alarms', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.reviewComments.set(1, MANKI_THREAD);
    github.reactionStatus.pulls = 403;
    const fetches = vi.mocked(fetch).mock.calls;
    const alarmAt = () => runInDurableObject(pr.stub, (_instance, state) => state.storage.getAlarm());
    await pr.send('issue_comment', pr.comment('@manki explain'));
    const replies = Array.from({ length: 30 }, (_, index) => 1001 + index);
    for (const id of replies) await pr.send('pull_request_review_comment', pr.reply('Fixed', { id }));

    await runDurableObjectAlarm(pr.stub);
    // The command's reaction is one call, and each reply's read and reaction are two.
    expect(github.reactions).toEqual(['issues/1001', ...replies.slice(0, 8).map((id) => `pulls/${id}`)]);
    expect(github.dispatches.map((dispatch) => dispatch.inputs.event).sort()).toEqual(['issue_comment', 'pull_request_review_comment']);
    // The two lanes that start in this alarm share one token.
    expect(github.mints.filter((mint) => mint.permissions.actions === 'write')).toHaveLength(1);
    expect(fetches.length).toBeLessThanOrEqual(SUBREQUEST_LIMIT);
    expect(await alarmAt()).toBe(Date.now());

    // A refused reaction is not tried again, and the comments that waited still get theirs.
    github.reactionStatus.pulls = 201;
    for (let alarm = 0; alarm < 3; alarm++) {
      const before = fetches.length;
      await runDurableObjectAlarm(pr.stub);
      expect(fetches.length - before).toBeLessThanOrEqual(SUBREQUEST_LIMIT);
    }
    expect(github.reactions).toEqual(['issues/1001', ...replies.map((id) => `pulls/${id}`)]);
    expect(logged(log, 'coordinator_reaction_failed').map((entry) => entry.comment_id)).toEqual(replies.slice(0, 8));
    expect(github.dispatches).toHaveLength(2);
    expect(await alarmAt()).toBeGreaterThan(Date.now());
  });

  it('reacts to no outsider, to no reply in a thread that is not certainly Manki\'s, and to nothing without dispatch', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.reviewComments.set(1, MANKI_THREAD);
    await pr.send('issue_comment', pr.outsiderComment('@manki review'));
    // The run answers no outsider, so their reply in a Manki thread reads nothing and gets nothing.
    await pr.send('pull_request_review_comment', pr.reply('Fixed', { author_association: 'NONE' }));
    await runDurableObjectAlarm(pr.stub);
    expect([github.reactions, github.reviewCommentReads]).toEqual([[], []]);

    // A person's thread, a person's comment that copies the marker, another workflow's comment, and Manki's answer in a person's thread.
    github.reviewComments.set(3, { user: { login: 'bob' }, body: MANKI_THREAD.body });
    github.reviewComments.set(4, { user: { login: 'github-actions[bot]' }, body: 'Coverage dropped here.' });
    github.reviewComments.set(5, { ...MANKI_THREAD, in_reply_to_id: 2 });
    for (const [id, in_reply_to_id] of [[1002, 2], [1003, 3], [1004, 4], [1005, 5]]) {
      await pr.send('pull_request_review_comment', pr.reply('Fixed', { id, in_reply_to_id }));
    }
    await runDurableObjectAlarm(pr.stub);
    expect([github.reactions, github.reviewCommentReads]).toEqual([[], [2, 3, 4, 5]]);

    // A comment that cannot be read settles nothing.
    github.reviewCommentStatus = 404;
    await pr.send('pull_request_review_comment', pr.reply('Fixed', { id: 1006 }));
    await runDurableObjectAlarm(pr.stub);
    expect(github.reactions).toEqual([]);
    expect(logged(log, 'coordinator_reaction_error')).toMatchObject([{ comment_id: 1006, error: 'Error: reading review comment 1 failed with 404' }]);

    setDispatchEnabled(false);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    github.repositoryStatus = 404;
    advanceClock(OPT_IN_TTL_MS + 1);
    setDispatchEnabled(true);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    expect(github.reactions).toEqual([]);
  });

  it.each<[string, (github: ReturnType<typeof fakeGitHub>) => void, string]>([
    ['a refused reaction', (github) => { github.reactionStatus.issues = 403; }, 'coordinator_reaction_failed'],
    ['a failed token mint', (github) => { github.mintFailures = [{ permission: 'issues', reply: 500 }]; }, 'coordinator_reaction_error'],
  ])('dispatches the command and still reacts to the others after %s', async (_case, fail, message) => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    fail(github);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await pr.send('pull_request_review_comment', reviewCommentEvent('@manki is this safe?', {}, 'created', { number: pr.number }));
    await runDurableObjectAlarm(pr.stub);
    expect(logged(log, message)).toMatchObject([{ comment_id: 1001 }]);
    expect(github.reactions).toContain('pulls/1001');
    expect(github.dispatches).toHaveLength(2);
  });

  it('holds the lane until the workflow_run webhook ends the run, then starts the next item', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('pull_request', pr.push(SHA_1));
    await pr.send('pull_request_review', pr.review());
    await runDurableObjectAlarm(pr.stub);
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(1);

    const runEnd = workflowRunEvent({ id: 9000, display_title: `Manki pull_request.synchronize on #${pr.number} (d-1)`, conclusion: 'success' });
    expect((await postWebhook({ event: 'workflow_run', payload: runEnd })).status).toBe(202);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'done', conclusion: 'success', note: 'run completed' }, { status: 'queued' }]);
    expect(await runInDurableObject(pr.stub, (_instance, state) => state.storage.getAlarm())).toBe(Date.now());

    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches.map((dispatch) => dispatch.inputs.event)).toEqual(['pull_request', 'pull_request_review']);
  });

  it.each([
    ['a push, then a reply in the same second', ['push', 'reply'], 'pull_request'],
    ['a reply, then a push in the same second', ['reply', 'push'], 'pull_request'],
    ['a review state check, then a reply', ['check', 'reply'], 'pull_request_review'],
    ['a review state check and a push, then a reply', ['check', 'push', 'reply'], 'pull_request_review'],
  ])('runs a thread reply before a review or a review state check for %s, and the oldest of those right after it', async (_case, order, after) => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    for (const item of order) {
      if (item === 'push') await pr.send('pull_request', pr.push(SHA_1));
      else if (item === 'check') await pr.send('pull_request_review', pr.review());
      else await pr.send('pull_request_review_comment', pr.reply('Fixed'));
    }
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches.map((dispatch) => dispatch.inputs.event)).toEqual(['pull_request_review_comment']);
    await pr.stub.runCompleted(key('d-reply'), 9000, 'success');
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches.map((dispatch) => dispatch.inputs.event)).toEqual(['pull_request_review_comment', after]);
  });

  it('starts a review at once when no reply is queued', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches.map((dispatch) => dispatch.inputs.event)).toEqual(['pull_request']);
  });

  it.each<[string, string, (pr: ReturnType<typeof pullRequest>, sha: string) => WebhookPayload]>([
    ['review', 'pull_request', (pr, sha) => pr.push(sha)],
    ['review state check', 'pull_request_review', (pr) => pr.review()],
  ])(`lets a %s go before replies once it was queued for ${REPLY_FIRST_MS / MINUTE} minutes`, async (_kind, event, payload) => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send(event, payload(pr, SHA_1));
    await pr.send('pull_request_review_comment', pr.reply('Fixed'));
    await runDurableObjectAlarm(pr.stub);
    // The reply runs long, a push or a review lands on the queued item, and another reply is queued meanwhile.
    advanceClock(REPLY_FIRST_MS);
    expect(await pr.send(event, payload(pr, SHA_2))).toEqual({ accepted: true, effect: 'merged into work 1' });
    await pr.send('pull_request_review_comment', pr.reply('Also fixed', { id: 1002, in_reply_to_id: 2 }));
    await pr.stub.runCompleted(key('d-reply'), 9000, 'success');
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches.map((dispatch) => dispatch.inputs.event)).toEqual(['pull_request_review_comment', event]);
  });

  it('runs a review before a reply once it waited behind a long run, so replies cannot starve it', async () => {
    // Without a waiting check only the time since the review was queued holds replies back.
    await setTakesOverCheck(REPOSITORY_ID, false);
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    // A push during the review, then a reply to the blocker the review posts once it ends.
    await pr.send('pull_request', pr.push(SHA_2));
    advanceClock(2 * REPLY_FIRST_MS);
    await pr.send('pull_request_review_comment', pr.reply('Fixed'));
    await pr.stub.runCompleted(key('d-review'), 9000, 'success');
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches.map((dispatch) => dispatch.inputs.event)).toEqual(['pull_request', 'pull_request']);
  });

  it('gives a token only to the run it dispatched, from its workflow on the default branch, while that run is active', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    const workflowRef = (file: string, branch = 'main') => `${OWNER}/${REPO}/.github/workflows/${file}@refs/heads/${branch}`;
    const ask = async (claims: Record<string, string> = {}) => {
      const token = await oidcToken({ claims: { repository_id: String(REPOSITORY_ID), workflow_ref: workflowRef('manki-dispatch.yml'), ...claims } });
      const response = await postToken({ token, body: { owner: OWNER, repo: REPO } });
      return response.status === 200 ? 200 : ((await response.json()) as { error: string }).error;
    };
    expect(await ask()).toBe(200);
    expect(await ask({ workflow_ref: workflowRef('ci.yml') })).toBe('Only the run Manki dispatched gets a token: run 9000 is not of manki-dispatch.yml');
    expect(await ask({ workflow_ref: workflowRef('manki-dispatch.yml', 'feature'), ref: 'refs/heads/feature' }))
      .toBe('Only the run Manki dispatched gets a token: run 9000 is not on main');
    expect(await ask({ run_id: '9999' })).toBe('Only the run Manki dispatched gets a token: run 9999 could not be read: 404');
    await pr.stub.runCompleted(key('d-end'), 9000, 'success');
    expect(await ask()).toBe('Only the run Manki dispatched gets a token: run 9000 is not active on this PR');

    // A dispatch answered without run details is matched by the delivery id in its run title, which then names the run.
    github.dispatchStatuses = [204];
    await pr.send('pull_request', pr.push(SHA_2), 'd-quiet');
    github.head = SHA_2;
    await runDurableObjectAlarm(pr.stub);
    github.runs.set(9500, { status: 'in_progress', event: 'workflow_dispatch', display_title: `Manki pull_request.synchronize on #${pr.number} (d-quiet)`, actor: { login: 'manki-review[bot]' } });
    expect(await ask({ run_id: '9500' })).toBe(200);
    expect((await workRows(pr.stub)).at(-1)).toMatchObject({ status: 'running', run_id: 9500 });
  });

  it('creates no state for the end of a run on a PR it never saw', async () => {
    fakeGitHub(999);
    const stub = coordinator(REPOSITORY_ID, 999);
    const runEnd = workflowRunEvent({ id: 4321, display_title: 'Manki issue_comment.created on #999 (d-x)' });
    expect((await postWebhook({ event: 'workflow_run', payload: runEnd })).status).toBe(202);
    expect(logged(log, 'coordinator_run_completed')).toMatchObject([{ accepted: false, reason: 'no coordinator state' }]);
    expect(await tableNames(stub)).toEqual([]);
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBeNull();
  });

  it('keeps the running state and the reports of the active run across a review, a pause, a failure and a cancel', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    const call = async (path: string, body: Record<string, unknown> = {}, runId = '9000') => {
      const token = await oidcToken({ claims: { repository_id: String(REPOSITORY_ID), run_id: runId } });
      const response = await postToken({ path, token, body: { owner: OWNER, repo: REPO, pr: pr.number, ...body } });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    const state = async () => (await call('/state')).body;
    const reviewed = { reviewed: { commit: SHA_1 }, approval: { commit: SHA_1, held: true }, pause: { reason: 'Round cap reached.' } };

    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    await pr.send('pull_request', pr.push(SHA_2));
    expect(await state()).toEqual({
      active: [{ lane: 'state', run_id: 9000, kind: 'review', event: 'pull_request.synchronize', head_sha: SHA_1, dispatched_at: new Date().toISOString(), modes: [] }],
      queue: [{ lane: 'state', kind: 'review', event: 'pull_request.synchronize', head_sha: SHA_2, enqueued_at: new Date().toISOString(), modes: [], comment_id: null }],
      last_reviewed: null,
      last_approval: null,
      pause: null,
      settings: { paused: false },
    });

    // Only the active run may report, and a replayed report writes nothing.
    expect(await call('/state/report', reviewed, '1234')).toEqual({ status: 403, body: { error: 'run 1234 is not active on this PR' } });
    expect(await call('/state/report', reviewed)).toEqual({ status: 200, body: { changed: ['reviewed', 'approval', 'pause'] } });
    const at = new Date().toISOString();
    advanceClock(MINUTE);
    expect(await call('/state/report', reviewed)).toEqual({ status: 200, body: { changed: [] } });
    expect(logged(log, 'state_report')).toEqual([
      expect.objectContaining({ pr: pr.number, run_id: 1234, accepted: false }),
      expect.objectContaining({ pr: pr.number, run_id: 9000, reviewed: { commit: SHA_1 }, accepted: true, changed: ['reviewed', 'approval', 'pause'] }),
      expect.objectContaining({ pr: pr.number, run_id: 9000, accepted: true, changed: [] }),
    ]);
    expect(log.mock.calls.flat().join('\n')).not.toContain('Bearer');
    const afterReview = {
      last_reviewed: { commit: SHA_1, run_id: 9000, at },
      last_approval: { commit: SHA_1, held: true, run_id: 9000, at },
      pause: { reason: 'Round cap reached.', at },
    };
    expect(await state()).toMatchObject(afterReview);

    // While paused, a push starts nothing. A question, a thread reply and a review request still run, and a failed or
    // cancelled run leaves the reported state as it was.
    expect(await pr.stub.runCompleted(key('d-1'), 9000, 'success')).toMatchObject({ accepted: true });
    expect(await call('/state/report', { pause: null })).toEqual({ status: 403, body: { error: 'run 9000 is not active on this PR' } });
    // The waiting push gets a check and the status line of the settings comment. A check that fails to post is logged,
    // and a later skip of the same head, such as a catch-up, posts it once.
    const notice = (status: string, head = SHA_1) => ['Round cap reached. Automatic review is paused.', '<!-- manki-bot -->', '', '---',
      `Last reviewed \`${SHA_1.slice(0, 7)}\` · head \`${head.slice(0, 7)}\` · ${status}`,
      '- [ ] Pause automatic reviews <!-- manki-box:pause -->', '<!-- manki-settings -->'].join('\n');
    // Comment ids have passed 2^31, which the GraphQL `databaseId` cannot hold.
    const settingsId = 6_737_561_759;
    github.issueComments.set(settingsId, notice('automatic review paused'));
    Object.assign(github, { head: SHA_2, checkRunStatus: 502 });
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(1);
    expect((await workRows(pr.stub)).at(-1)).toMatchObject({ head_sha: SHA_2, status: 'skipped', note: 'pull request is paused' });
    expect(logged(log, 'coordinator_paused_report_failed')).toMatchObject([
      { head_sha: SHA_2, part: 'check', error: 'creating the Automatic review paused check failed with 502' },
    ]);
    // The status line names the waiting push as the head, as Manki writes it.
    expect(github.issueComments.get(settingsId)).toBe(notice(`automatic review paused, \`${SHA_2.slice(0, 7)}\` waits`, SHA_2));
    github.checkRunStatus = 201;
    const pausedCheck = {
      name: 'Manki', head_sha: SHA_2, status: 'completed', conclusion: 'action_required', details_url: `https://github.com/${OWNER}/${REPO}/pull/${pr.number}`,
      output: {
        title: 'Automatic review paused',
        summary: 'Round cap reached. Automatic review is paused, so this commit waits. '
          + "Tick **Review now** or **Review again**, whichever Manki's settings comment shows, to review it.",
      },
    };
    const catchUp = { installationId: INSTALLATION_ID, repositoryId: REPOSITORY_ID, owner: OWNER, ownerId: OWNER_ID, repo: REPO, defaultBranch: 'main', number: pr.number };
    for (const _ of [1, 2]) {
      await pr.stub.catchUp(catchUp, SHA_2);
      await runDurableObjectAlarm(pr.stub);
    }
    expect(github.checkRuns).toEqual([pausedCheck]);
    expect((await workRows(pr.stub)).at(-1)).toMatchObject({ head_sha: SHA_2, status: 'skipped', note: 'pull request is paused' });
    for (const permissions of [{ checks: 'write' }, { issues: 'write', pull_requests: 'write' }]) {
      expect(github.mints).toContainEqual({ permissions, repository_ids: [REPOSITORY_ID] });
    }
    const request = async (event: string, payload: WebhookPayload) => {
      await pr.send(event, payload);
      await runDurableObjectAlarm(pr.stub);
    };
    await request('issue_comment', pr.comment('@manki explain the pause'));
    expect(await state()).toMatchObject({ active: [{ run_id: 9001, lane: 'chat', event: 'issue_comment.created' }], queue: [], ...afterReview });
    expect(await pr.stub.runCompleted(key('d-2'), 9001, 'failure')).toMatchObject({ accepted: true });
    await request('pull_request_review_comment', pr.reply('Fixed'));
    expect(await state()).toMatchObject({ active: [{ run_id: 9002, event: 'pull_request_review_comment.created' }] });
    expect(await pr.stub.runCompleted(key('d-3'), 9002, 'cancelled')).toMatchObject({ accepted: true });
    expect(await state()).toMatchObject({ active: [], queue: [], ...afterReview });

    // A later run lifts the pause and records its own review, and pushes start runs again.
    await request('issue_comment', pr.comment('@manki review'));
    expect(await state()).toMatchObject({ active: [{ run_id: 9003, event: 'issue_comment.created' }] });
    expect(await call('/state/report', { reviewed: { commit: SHA_2 }, pause: null }, '9003')).toEqual({ status: 200, body: { changed: ['reviewed', 'pause'] } });
    expect(await state()).toMatchObject({ last_reviewed: { commit: SHA_2, run_id: 9003 }, pause: null, last_approval: afterReview.last_approval });
    // A withdrawn approval clears the stored one, and clearing it again changes nothing.
    expect(await call('/state/report', { approval: null }, '9003')).toEqual({ status: 200, body: { changed: ['approval'] } });
    expect(await call('/state/report', { approval: null }, '9003')).toEqual({ status: 200, body: { changed: [] } });
    expect(await state()).toMatchObject({ last_reviewed: { commit: SHA_2, run_id: 9003 }, pause: null, last_approval: null });
    expect(await pr.stub.runCompleted(key('d-4'), 9003, 'success')).toMatchObject({ accepted: true });
    github.head = SHA_3;
    await pr.send('pull_request', pr.push(SHA_3));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches.at(-1)?.inputs).toMatchObject({ event: 'pull_request', head_sha: SHA_3 });
    expect(github.checkRuns).toEqual([pausedCheck]);
  });

  it('keeps a closed PR while its run is still running, then deletes it a week after the close', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(await pr.send('pull_request', pr.close(false))).toEqual({ accepted: true, effect: 'closed, nothing queued' });
    github.cancelStatuses = [500, 500];
    advanceClock(DELIVERY_RETENTION_MS + 1);
    await runDurableObjectAlarm(pr.stub);
    expect(logged(log, 'coordinator_deleted')).toEqual([]);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running', run_id: 9000 }]);
    // The past retention date does not wake the alarm at once. The next poll does.
    expect(await runInDurableObject(pr.stub, (_instance, state) => state.storage.getAlarm())).toBeGreaterThan(Date.now());

    // The run's end arrives after the close and does not count the PR as open again.
    expect(await pr.stub.runCompleted(key('d-end'), 9000, 'success')).toMatchObject({ accepted: true });
    await runDurableObjectAlarm(pr.stub);
    expect(await tableNames(pr.stub)).toEqual([]);
  });

  it('returns an empty state for a PR it never saw, without creating storage', async () => {
    const pr = pullRequest();
    fakeGitHub(pr.number);
    const token = await oidcToken({ claims: { repository_id: String(REPOSITORY_ID), run_id: '9000' } });
    const response = await postToken({ path: '/state', token, body: { owner: OWNER, repo: REPO, pr: pr.number } });
    expect(await response.json()).toEqual({ active: [], queue: [], last_reviewed: null, last_approval: null, pause: null, settings: { paused: false } });
    const report = await postToken({ path: '/state/report', token, body: { owner: OWNER, repo: REPO, pr: pr.number, pause: null } });
    expect(report.status).toBe(403);
    expect(await tableNames(pr.stub)).toEqual([]);
  });

  it.each([
    ['a missing PR', {}, undefined, 400, 'pr must be a positive integer'],
    ['a PR given as a string', { pr: '7' }, undefined, 400, 'pr must be a positive integer'],
    ['a short commit', { pr: 7, reviewed: { commit: 'abc1234' } }, undefined, 400, 'reviewed must be { commit } with a full commit SHA'],
    ['an approval without held', { pr: 7, approval: { commit: SHA_1 } }, undefined, 400, 'approval must be null or { commit, held } with a full commit SHA'],
    ['an approval given as false', { pr: 7, approval: false }, undefined, 400, 'approval must be null or { commit, held } with a full commit SHA'],
    ['an empty pause reason', { pr: 7, pause: { reason: '' } }, undefined, 400, 'pause must be null or { reason } with a reason of 1 to 1024 characters'],
    ['a pause reason over 1024 characters', { pr: 7, pause: { reason: 'x'.repeat(1025) } }, undefined, 400, 'pause must be null or { reason } with a reason of 1 to 1024 characters'],
    ['a token without a run_id claim', { pr: 7 }, null, 403, 'OIDC verification failed'],
  ])('refuses a report with %s', async (_case, body, runId, status, error) => {
    fakeGitHub(7);
    const token = await oidcToken({ claims: { repository_id: String(REPOSITORY_ID), run_id: runId === null ? undefined : '9000' } });
    const response = await postToken({ path: '/state/report', token, body: { owner: OWNER, repo: REPO, ...body } });
    expect({ status: response.status, error: ((await response.json()) as { error: string }).error }).toEqual({ status, error });
  });

  it('refuses a state request without a valid OIDC token for the repository', async () => {
    fakeGitHub(7);
    expect((await postToken({ path: '/state', token: null, body: { owner: OWNER, repo: REPO, pr: 7 } })).status).toBe(401);
    const other = await oidcToken({ claims: { repository: `${OWNER}/other` } });
    expect((await postToken({ path: '/state', token: other, body: { owner: OWNER, repo: REPO, pr: 7 } })).status).toBe(403);
  });

  it('ignores the end of a run it does not hold and a replayed run end', async () => {
    const pr = pullRequest();
    fakeGitHub(pr.number);
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(await pr.stub.runCompleted(key('d-other'), 1234, 'success')).toEqual({ accepted: false, reason: 'no running item for run 1234' });
    expect(await pr.stub.runCompleted(key('d-end', 'end'), 9000, 'failure')).toMatchObject({ accepted: true });
    expect(await pr.stub.runCompleted(key('d-end'), 9000, 'failure')).toEqual({ accepted: false, reason: 'duplicate delivery' });
    expect(await pr.stub.runCompleted(key('d-replayed', 'end'), 9000, 'failure')).toEqual({ accepted: false, reason: 'duplicate delivery' });
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'done', conclusion: 'failure' }]);
  });

  it('tracks a run that started while a close dropped its item', async () => {
    const pr = pullRequest();
    fakeGitHub(pr.number);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let dispatching = false;
    const fake = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      if (new Request(input, init).url.endsWith('/dispatches')) {
        dispatching = true;
        await held;
      }
      return fake(input, init);
    });
    await pr.send('issue_comment', pr.comment('@manki explain'));
    const alarm = runDurableObjectAlarm(pr.stub);
    await vi.waitFor(() => expect(dispatching).toBe(true));
    await pr.send('pull_request', pr.close(true));
    release();
    await alarm;
    expect(await workRows(pr.stub)).toMatchObject([
      { kind: 'comment', status: 'running', run_id: 9000 },
      { kind: 'merged', status: 'queued' },
    ]);
  });

  it('does not review a head again for a late redelivery of its push', async () => {
    const pr = pullRequest();
    fakeGitHub(pr.number);
    await pr.stub.catchUp(
      { installationId: INSTALLATION_ID, repositoryId: REPOSITORY_ID, owner: OWNER, ownerId: OWNER_ID, repo: REPO, defaultBranch: 'main', number: pr.number },
      SHA_1,
    );
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running', head_sha: SHA_1 }]);
    expect(await pr.send('pull_request', pr.push(SHA_1))).toEqual({ accepted: true, effect: 'head already reviewed or under review' });

    await pr.stub.runCompleted(key('d-end'), 9000, 'success');
    expect(await pr.stub.catchUpState(SHA_1)).toBe('handled');
    expect(await pr.send('pull_request', pr.push(SHA_1))).toEqual({ accepted: true, effect: 'head already reviewed or under review' });
    expect(await pr.send('pull_request', pr.push(SHA_2))).toEqual({ accepted: true, effect: 'queued work 2' });
  });

  describe('a PR marked ready', () => {
    const CHECK = { lane: 'state', kind: 'review_state', event: 'pull_request.approval_check' };
    const ready = (pr: ReturnType<typeof pullRequest>, sha: string) => pr.push(sha, 'ready_for_review');
    const resolve = (pr: ReturnType<typeof pullRequest>, sha: string) =>
      reviewThreadEvent('resolved', { number: pr.number, head: { sha, repo: { full_name: 'manki-review/manki' } } });
    const events = (github: ReturnType<typeof fakeGitHub>) => github.dispatches.map(({ inputs }) => `${inputs.event}.${inputs.action}`);
    /** A PR whose push of `SHA_1` got a review run that ended in success. */
    const reviewed = async (change: Record<string, unknown> = {}) => {
      const pr = pullRequest();
      const github = Object.assign(fakeGitHub(pr.number), change);
      await pr.send('pull_request', pr.push(SHA_1));
      await runDurableObjectAlarm(pr.stub);
      await pr.stub.runCompleted(key('d-reviewed'), 9000, 'success');
      return { pr, github };
    };

    it('gets the approval check on a head with a successful review run, which starts no review', async () => {
      const { pr, github } = await reviewed({ draft: true, config: 'drafts: review' });
      github.draft = false;
      const [configReads, waitingChecks] = [github.configReads.length, github.waitingChecks.length];
      expect(await pr.send('pull_request', ready(pr, SHA_1), 'd-ready')).toEqual({ accepted: true, effect: 'queued work 2' });
      // The same delivery again queues nothing, and neither does a late `opened` or push of the head.
      expect(await pr.send('pull_request', ready(pr, SHA_1), 'd-ready')).toEqual({ accepted: false, reason: 'duplicate delivery' });
      for (const action of ['opened', 'synchronize']) {
        expect(await pr.send('pull_request', pr.push(SHA_1, action))).toEqual({ accepted: true, effect: 'head already reviewed or under review' });
      }
      await runDurableObjectAlarm(pr.stub);
      expect(github.dispatches.at(-1)?.inputs).toEqual({ event: 'pull_request', action: 'approval_check', pr: String(pr.number), head_sha: SHA_1, delivery_id: 'd-ready' });
      // Only a review reads the config, shows a waiting check or reports a skip.
      expect(github.configReads).toHaveLength(configReads);
      expect(github.waitingChecks).toHaveLength(waitingChecks);
      expect(github.checkRuns).toEqual([]);
      expect(await workRows(pr.stub)).toMatchObject([{ kind: 'review', status: 'done' }, { ...CHECK, head_sha: SHA_1, status: 'running', run_id: 9001 }]);
      // The check is no review of a head, so a head only it ran for is still reviewed.
      await pr.stub.runCompleted(key('d-checked'), 9001, 'success');
      expect(await pr.stub.catchUpState(SHA_2)).toBe('needed');
      expect(await pr.send('pull_request', ready(pr, SHA_1))).toEqual({ accepted: true, effect: 'queued work 3' });
    });

    it('gets the approval check on a head a review command had reviewed, by the commit that run started for', async () => {
      const pr = pullRequest();
      const github = fakeGitHub(pr.number);
      await pr.send('issue_comment', pr.comment('@manki review'));
      await runDurableObjectAlarm(pr.stub);
      expect(await workRows(pr.stub)).toMatchObject([{ kind: 'review', status: 'running', head_sha: null, run_head: SHA_1 }]);
      await pr.stub.runCompleted(key('d-reviewed'), 9000, 'success');
      // Another head has no review, so marking the PR ready on it starts one.
      expect(await pr.send('pull_request', ready(pr, SHA_1))).toEqual({ accepted: true, effect: 'queued work 2' });
      expect(await pr.send('pull_request', ready(pr, SHA_2))).toEqual({ accepted: true, effect: 'queued work 3' });
      expect(await workRows(pr.stub)).toMatchObject([{ kind: 'review' }, { ...CHECK, head_sha: SHA_1 }, { kind: 'review', event: 'pull_request.ready_for_review', head_sha: SHA_2 }]);
      expect(github.dispatches).toHaveLength(1);
    });

    it('gets the approval check on a head a run reported as reviewed, as a run that started late reviews the head it finds', async () => {
      const pr = pullRequest();
      fakeGitHub(pr.number);
      await pr.send('pull_request', pr.push(SHA_1));
      await runDurableObjectAlarm(pr.stub);
      await pr.stub.report(9000, { reviewed: { commit: SHA_2 } });
      await pr.stub.runCompleted(key('d-reviewed'), 9000, 'success');
      expect(await pr.send('pull_request', ready(pr, SHA_2))).toEqual({ accepted: true, effect: 'queued work 2' });
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ ...CHECK, head_sha: SHA_2 });
    });

    it('gets the approval check of a reviewed head during a pause and under a skip rule, as a resolved thread does', async () => {
      const paused = pullRequest();
      const github = fakeGitHub(paused.number);
      await paused.send('pull_request', paused.push(SHA_1));
      await runDurableObjectAlarm(paused.stub);
      expect(await paused.stub.report(9000, { pause: { reason: 'Round cap reached.' } })).toEqual({ accepted: true, changed: ['pause'] });
      await paused.stub.runCompleted(key('d-reviewed'), 9000, 'success');
      await paused.send('pull_request', ready(paused, SHA_1));
      await runDurableObjectAlarm(paused.stub);
      expect(events(github)).toEqual(['pull_request.synchronize', 'pull_request.approval_check']);
      expect(github.checkRuns).toEqual([]);
      // A head without a review still waits out the pause.
      await paused.stub.runCompleted(key('d-checked'), 9001, 'success');
      github.head = SHA_2;
      await paused.send('pull_request', ready(paused, SHA_2));
      await runDurableObjectAlarm(paused.stub);
      expect(github.dispatches).toHaveLength(2);
      expect((await workRows(paused.stub)).at(-1)).toMatchObject({ kind: 'review', status: 'skipped', note: 'pull request is paused' });

      const skipped = await reviewed();
      Object.assign(skipped.github, { config: 'skip_labels: [dependencies]', labels: ['dependencies'] });
      await skipped.pr.send('pull_request', ready(skipped.pr, SHA_1));
      await runDurableObjectAlarm(skipped.pr.stub);
      expect(events(skipped.github)).toEqual(['pull_request.synchronize', 'pull_request.approval_check']);
      expect(skipped.github.checkRuns).toEqual([]);
    });

    it('starts the first review of a head that has none, as for a draft that was dropped', async () => {
      const pr = pullRequest();
      const github = Object.assign(fakeGitHub(pr.number), { draft: true });
      await pr.send('pull_request', pr.push(SHA_1));
      await runDurableObjectAlarm(pr.stub);
      github.draft = false;
      await pr.send('pull_request', ready(pr, SHA_1));
      await runDurableObjectAlarm(pr.stub);
      expect(events(github)).toEqual(['pull_request.ready_for_review']);
      expect(await workRows(pr.stub)).toMatchObject([
        { kind: 'review', status: 'dropped', note: 'pull request is a draft' },
        { kind: 'draft_notice' },
        { kind: 'review', event: 'pull_request.ready_for_review', status: 'running', run_head: SHA_1 },
      ]);
    });

    it('gets the approval check only after a review of the head that is queued or running has ended', async () => {
      const running = pullRequest();
      const github = fakeGitHub(running.number);
      await running.send('pull_request', running.push(SHA_1));
      await runDurableObjectAlarm(running.stub);
      expect(await running.send('pull_request', ready(running, SHA_1))).toEqual({ accepted: true, effect: 'queued work 2' });
      await runDurableObjectAlarm(running.stub);
      expect(await workRows(running.stub)).toMatchObject([{ kind: 'review', status: 'running' }, { ...CHECK, status: 'queued' }]);
      // A run that never started is queued again, and still goes before the check.
      github.runs.set(9000, { status: 'queued' });
      advanceClock(QUEUED_RUN_TIMEOUT_MS + 1);
      await runDurableObjectAlarm(running.stub);
      expect(await workRows(running.stub)).toMatchObject([{ kind: 'review', status: 'running', run_id: 9001, requeues: 1 }, { ...CHECK, status: 'queued' }]);
      await running.stub.runCompleted(key('d-reviewed'), 9001, 'success');
      await runDurableObjectAlarm(running.stub);
      expect(events(github)).toEqual(['pull_request.synchronize', 'pull_request.synchronize', 'pull_request.approval_check']);

      // A check queued before the review runs before it, so the ready event does not join that one.
      const queued = pullRequest();
      const other = fakeGitHub(queued.number);
      await queued.send('pull_request_review_comment', queued.reply('Fixed'));
      await runDurableObjectAlarm(queued.stub);
      expect(await queued.send('pull_request_review_thread', resolve(queued, SHA_1))).toEqual({ accepted: true, effect: 'queued work 2' });
      expect(await queued.send('pull_request', queued.push(SHA_1))).toEqual({ accepted: true, effect: 'queued work 3' });
      expect(await queued.send('pull_request', ready(queued, SHA_1))).toEqual({ accepted: true, effect: 'queued work 4' });
      // A second ready event joins the check behind the review.
      expect(await queued.send('pull_request', ready(queued, SHA_1))).toEqual({ accepted: true, effect: 'merged into work 4' });
      for (const run of [9000, 9001, 9002]) {
        await queued.stub.runCompleted(key(`d-end-${run}`), run, 'success');
        await runDurableObjectAlarm(queued.stub);
      }
      expect(events(other)).toEqual([
        'pull_request_review_comment.created', 'pull_request_review_thread.resolved', 'pull_request.synchronize', 'pull_request.approval_check',
      ]);
    });

    it('keeps the approval check apart from the review state check of another head', async () => {
      const { pr } = await reviewed();
      expect(await pr.send('pull_request', ready(pr, SHA_1))).toEqual({ accepted: true, effect: 'queued work 2' });
      // Manki runs the approval check only while its head is the PR's, so a thread change on a newer head needs its own check.
      expect(await pr.send('pull_request_review_thread', resolve(pr, SHA_2))).toEqual({ accepted: true, effect: 'queued work 3' });
      expect(await pr.send('pull_request_review_thread', resolve(pr, SHA_1))).toEqual({ accepted: true, effect: 'merged into work 2' });
      expect(await workRows(pr.stub)).toMatchObject([
        { kind: 'review' }, { ...CHECK, head_sha: SHA_1 }, { kind: 'review_state', event: 'pull_request_review_thread.resolved', head_sha: SHA_2 },
      ]);
    });
  });

  it.each([
    ['failed', 'failure'],
    ['was cancelled', 'cancelled'],
  ])('reviews a head again when its run %s', async (_case, conclusion) => {
    const pr = pullRequest();
    fakeGitHub(pr.number);
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    await pr.stub.runCompleted(key('d-end'), 9000, conclusion);
    expect(await pr.stub.catchUpState(SHA_1)).toBe('needed');
    expect(await pr.send('pull_request', pr.push(SHA_1))).toEqual({ accepted: true, effect: 'queued work 2' });
  });

  it('reviews a head again when its run was deleted', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    github.runs.delete(9000);
    advanceClock(POLL_MS);
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'done', note: 'run deleted' }]);
    expect(await pr.stub.catchUpState(SHA_1)).toBe('needed');
  });

  it('queues a review of a new head pushed while a review runs', async () => {
    const pr = pullRequest();
    fakeGitHub(pr.number);
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(await pr.send('pull_request', pr.push(SHA_2))).toEqual({ accepted: true, effect: 'queued work 2' });
  });

  it('dispatches one review for two review commands in a row, and queues a command made while it runs', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('issue_comment', pr.comment('@manki review'));
    await pr.send('issue_comment', { ...pr.comment('@manki review'), comment: { id: 1002, body: '@manki review', user: { login: 'bob', type: 'User' }, author_association: 'MEMBER' } }, 'd-second');
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches.map((dispatch) => dispatch.inputs)).toMatchObject([{ event: 'issue_comment', comment_id: '1002', delivery_id: 'd-second' }]);

    // The head can move before the next run starts, so a command during the run gets its own.
    expect(await pr.send('issue_comment', { ...pr.comment('@manki review'), comment: { id: 1003, body: '@manki review', user: { login: 'bob', type: 'User' }, author_association: 'MEMBER' } }))
      .toEqual({ accepted: true, effect: 'queued work 2' });
    expect((await workRows(pr.stub)).map((row) => [row.object_id, row.status])).toEqual([[1002, 'running'], [1003, 'queued']]);
  });

  it('reviews the head the PR has when the review starts', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.head = SHA_3;
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches[0].inputs.head_sha).toBe(SHA_3);
  });

  it.each([
    ['closed', { prState: 'closed' }, 'pull request closed'],
    ['a draft', { draft: true }, 'pull request is a draft'],
    ['a draft whose base config skips drafts', { draft: true, config: 'drafts: skip' }, 'pull request is a draft'],
    ['a draft whose base config sets an unknown drafts value', { draft: true, config: 'drafts: always' }, 'pull request is a draft'],
  ])('drops a review when the PR is %s', async (_case, change, note) => {
    const pr = pullRequest();
    const github = Object.assign(fakeGitHub(pr.number), change);
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toEqual([]);
    expect((await workRows(pr.stub))[0]).toMatchObject({ status: 'dropped', note });
  });

  it('reviews a closed or merged PR on a review command, unless an open PR has its head', async () => {
    const pr = pullRequest();
    // The mergeability of a closed PR holds no review, and with no open PR on its head the head check holds none either.
    const github = Object.assign(fakeGitHub(pr.number), { prState: 'closed', mergeable: [false] as Array<boolean | null>, mergeableState: 'dirty' });
    log.mockClear();
    await pr.send('issue_comment', pr.comment('@manki review'));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches.map((dispatch) => dispatch.inputs)).toMatchObject([{ event: 'issue_comment', comment_id: String(COMMENT_ID) }]);
    expect(await workRows(pr.stub)).toMatchObject([{ kind: 'review', status: 'running' }]);
    expect([github.pullLists, github.comments, logged(log, 'coordinator_head_pulls_unsure')]).toEqual([[SHA_1], [], []]);

    // Any open PR with the same head is reviewed instead, also one with a higher number.
    const closed = pullRequest();
    const open = pullRequest();
    const held = Object.assign(fakeGitHub(closed.number), { prState: 'closed', otherPulls: [{ number: open.number }] });
    await closed.send('issue_comment', closed.comment('@manki review'));
    await runDurableObjectAlarm(closed.stub);
    expect(held.dispatches).toEqual([]);
    expect(await workRows(closed.stub)).toMatchObject([{ kind: 'review', status: 'skipped', note: `#${open.number} has the same head commit` }]);
    expect(held.comments).toEqual([`Manki reviews one pull request per commit. #${open.number} has the same head commit \`1111111\` and is open, while this pull request is closed, so Manki reviews #${open.number} and not this pull request. `
      + `The \`Manki\` check shown here is the one of #${open.number}. To have this pull request reviewed, close #${open.number} and comment \`/manki review\` here.\n\n${CONFLICT_NOTE_MARKER}`]);

    // A list that still shows the closed PR as open contradicts the read, so the review runs instead of holding for itself.
    const lagging = pullRequest();
    const listed = Object.assign(fakeGitHub(lagging.number), { prState: 'closed', listsOwnPull: false, otherPulls: [{ number: lagging.number }, { number: open.number }] });
    log.mockClear();
    await lagging.send('issue_comment', lagging.comment('@manki review'));
    await runDurableObjectAlarm(lagging.stub);
    expect(listed.dispatches).toHaveLength(1);
    expect(logged(log, 'coordinator_head_pulls_unsure')).toEqual([expect.objectContaining({ reason: 'the list names this closed pull request as open' })]);
  });

  it('reviews a draft automatically when the base config sets `drafts: review`, and still answers comments on a draft', async () => {
    const pr = pullRequest();
    const github = Object.assign(fakeGitHub(pr.number), { draft: true, baseRef: 'develop' });
    await pr.send('pull_request', pr.push(SHA_1, 'opened'));
    await pr.send('pull_request_review_comment', pr.reply('Fixed'));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches.map((dispatch) => dispatch.inputs.event)).toEqual(['pull_request_review_comment']);
    await pr.stub.runCompleted(key('d-reply'), 9000, 'success');
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(1);
    expect((await workRows(pr.stub))[0]).toMatchObject({ status: 'dropped', note: 'pull request is a draft' });

    github.config = 'drafts: review';
    await pr.send('pull_request', pr.push(SHA_2));
    github.head = SHA_2;
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches.at(-1)?.inputs).toMatchObject({ event: 'pull_request', head_sha: SHA_2 });
    // The base branch had no file at the first push, so the default branch's stood in, and had none either.
    expect(github.configReads).toEqual(['develop', 'main', 'develop']);
    await pr.stub.runCompleted(key('d-draft'), 9001, 'success');

    // A retry after a dispatch attempt keeps the first attempt's decision, since that attempt's run may have started.
    github.dispatchStatuses = [502];
    await pr.send('pull_request', pr.push(SHA_3));
    github.head = SHA_3;
    await runDurableObjectAlarm(pr.stub);
    github.config = null;
    advanceClock(DISPATCH_BACKOFF_MS[0]);
    await runDurableObjectAlarm(pr.stub);
    expect(github.configReads).toHaveLength(4);
    expect(github.dispatches.at(-1)?.inputs).toMatchObject({ event: 'pull_request', head_sha: SHA_3 });
    expect((await workRows(pr.stub)).at(-1)).toMatchObject({ status: 'running' });
  });

  it('skips a review of a PR that conflicts with its base, with one note it replaces and a rebase check', async () => {
    const pr = pullRequest();
    const github = Object.assign(fakeGitHub(pr.number), { mergeable: [false] as Array<boolean | null>, mergeableState: 'dirty', baseRef: 'develop' });
    const note = 'This PR conflicts with `develop`. Rebase it, and Manki reviews it then.';
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toEqual([]);
    expect(github.comments).toEqual([`${note}\n\n${CONFLICT_NOTE_MARKER}`]);
    expect(github.checkRuns).toEqual([{
      name: 'Manki', head_sha: SHA_1, status: 'completed', conclusion: 'action_required',
      details_url: `https://github.com/${OWNER}/${REPO}/pull/${pr.number}`, output: { title: 'Rebase needed', summary: note },
    }]);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'skipped', conclusion: 'conflict', note: 'conflicts with develop' }]);
    expect(logged(log, 'coordinator_finished')).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'skipped', conclusion: 'conflict' })]));
    // The cron leaves the skipped head alone, so it posts the note again only on a new push or a review request.
    expect(await pr.stub.catchUpState(SHA_1)).toBe('handled');
    expect(await pr.send('pull_request', pr.push(SHA_1, 'ready_for_review'))).toEqual({ accepted: true, effect: 'head already reviewed or under review' });

    // A review request on the still conflicting PR replaces the note instead of adding one.
    github.mergeable = [null, false];
    github.mergeableState = 'unknown';
    await pr.send('issue_comment', pr.comment('@manki review'));
    await runDurableObjectAlarm(pr.stub);
    advanceClock(5_000);
    github.mergeableState = 'dirty';
    await runDurableObjectAlarm(pr.stub);
    expect(github.comments).toHaveLength(1);
    expect(github.issueComments.get(5005)).toBe(`${note}\n\n${CONFLICT_NOTE_MARKER}`);
    expect(github.dispatches).toEqual([]);

    // Once Manki deleted the note after a review, the next skip posts it again.
    github.deletedComments.add(5005);
    await pr.send('pull_request', pr.push(SHA_2));
    github.head = SHA_2;
    github.mergeable = [false];
    await runDurableObjectAlarm(pr.stub);
    expect(github.comments).toHaveLength(2);
    expect(github.checkRuns.map((check) => check.head_sha)).toEqual([SHA_1, SHA_1, SHA_2]);
  });

  it('skips a conflicting PR at once when its note cannot be posted, and posts the note on the next skip', async () => {
    const pr = pullRequest();
    const github = Object.assign(fakeGitHub(pr.number), { mergeable: [false] as Array<boolean | null>, mergeableState: 'dirty', commentStatus: 403 });
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toEqual([]);
    expect(github.checkRuns.map((check) => check.head_sha)).toEqual([SHA_1]);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'skipped', conclusion: 'conflict', errors: 0 }]);
    expect(logged(log, 'coordinator_conflict_note_failed')).toMatchObject([{ error: 'Error: posting the note failed with 403' }]);
    // A comment on a pull request needs `pull_requests: write`.
    expect(github.mints).toContainEqual({ permissions: { issues: 'write', pull_requests: 'write' }, repository_ids: [REPOSITORY_ID] });

    github.commentStatus = 201;
    await pr.send('pull_request', pr.push(SHA_2));
    github.head = SHA_2;
    github.mergeable = [false];
    await runDurableObjectAlarm(pr.stub);
    expect(github.comments).toHaveLength(2);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'skipped' }, { status: 'skipped', conclusion: 'conflict' }]);
  });

  it('reviews only the lowest numbered open PR of a head commit, and tells every other one which PR that is', async () => {
    // Two PRs of one branch get their push at the same moment. Each coordinator lists the commit's PRs and sees the other.
    const first = pullRequest();
    const second = pullRequest();
    const firstGitHub = Object.assign(fakeGitHub(first.number), { otherPulls: [{ number: second.number }] });
    await first.send('pull_request', first.push(SHA_1));
    await runDurableObjectAlarm(first.stub);
    expect(firstGitHub.pullLists).toEqual([SHA_1]);
    expect(firstGitHub.dispatches).toHaveLength(1);
    expect(firstGitHub.comments).toEqual([]);

    const held = `#${first.number} has the same head commit`;
    const github = Object.assign(fakeGitHub(second.number), { otherPulls: [{ number: first.number }] });
    await second.send('pull_request', second.push(SHA_1));
    await runDurableObjectAlarm(second.stub);
    expect(github.dispatches).toEqual([]);
    // It gets no check, which would be the newest on the commit the reviewed PR shares.
    expect(github.checkRuns).toEqual([]);
    expect(github.waitingChecks).toEqual([]);
    expect(await workRows(second.stub)).toMatchObject([{ status: 'skipped', note: held, conclusion: null }]);
    expect(github.comments).toEqual([expect.stringMatching(new RegExp(
      `^Manki reviews one pull request per commit\\. #${first.number} has the same head commit \`1111111\` and the lower number.*${CONFLICT_NOTE_MARKER}$`, 's',
    ))]);

    // A catch-up of the same head is held too, and the note is not posted again.
    const catchUp = { installationId: INSTALLATION_ID, repositoryId: REPOSITORY_ID, owner: OWNER, ownerId: OWNER_ID, repo: REPO, defaultBranch: 'main', number: second.number };
    expect((await second.stub.catchUp(catchUp, SHA_1)).accepted).toBe(true);
    await runDurableObjectAlarm(second.stub);
    expect(github.comments).toHaveLength(1);
    expect(github.deletes).toEqual([]);

    // A review command is held as well. Each one is answered: the note replaces the older one as a new comment below it.
    for (const [action, notes] of [['created', 2], ['edited', 3]] as const) {
      await second.send('issue_comment', second.comment('@manki review', action));
      await runDurableObjectAlarm(second.stub);
      expect(github.comments).toHaveLength(notes);
      expect(github.deletes).toHaveLength(notes - 1);
      expect(github.comments.at(-1)).toBe(github.comments[0]);
    }
    expect(github.reactions).toEqual([`issues/${COMMENT_ID}`, `issues/${COMMENT_ID}`]);
    expect(github.dispatches).toEqual([]);
    expect((await workRows(second.stub)).map((row) => row.note)).toEqual([held, held, held, held]);

    // Each of these is reviewed: nothing else shares its head, or GitHub's answer leaves that in doubt.
    const below = () => ({ number: pullRequest().number });
    const many = Array.from({ length: 99 }, (_unused, index) => ({ number: index + 1 }));
    const unsure = (reason: unknown) => [expect.objectContaining({ head_sha: SHA_1, reason })];
    for (const [set, doubt] of [
      // The lower PR closed, so its number no longer counts.
      [() => ({ otherPulls: [{ ...below(), state: 'closed' }] }), []],
      // A stacked PR contains the commit, with another head.
      [() => ({ otherPulls: [{ ...below(), head: SHA_2 }] }), []],
      // A fork's PR has the commit as its head, and this PR is a branch copy of it.
      [() => ({ otherPulls: [{ ...below(), repositoryId: REPOSITORY_ID + 1 }] }), []],
      [() => ({ otherPulls: [below()], pullListStatus: 500 }), unsure('listing the pull requests of the commit failed with 500')],
      [() => ({ otherPulls: [below()], pullListStatus: 0 }), unsure('listing the pull requests of the commit failed: connection lost')],
      [() => ({ pullListBody: 'Bad gateway' }), unsure(expect.stringMatching(/^listing the pull requests of the commit failed: /))],
      // A reply that is no list, or a list with an entry that cannot be read, is not a whole answer.
      ...[{ message: 'Moved' }, null, [null], [{ number: 1, state: 'open' }], [{ number: 1, state: 'open', head: null }], [{ state: 'open', head: { sha: SHA_1 } }]]
        .map((pullListBody) => [() => ({ pullListBody }), unsure('the reply is not a list of pull requests')] as [() => object, unknown[]]),
      // GitHub lists only the merged PR for a commit of the default branch.
      [() => ({ otherPulls: [{ ...below(), state: 'closed' }], listsOwnPull: false }), unsure('the list does not name this pull request')],
      [() => ({ otherPulls: many }), unsure('the list may be cut off')],
    ] as Array<[() => Partial<ReturnType<typeof fakeGitHub>>, unknown[]]>) {
      const changes = set();
      const pr = pullRequest();
      const reviewed = Object.assign(fakeGitHub(pr.number), changes);
      log.mockClear();
      await pr.send('pull_request', pr.push(SHA_1));
      await runDurableObjectAlarm(pr.stub);
      expect(reviewed.dispatches).toHaveLength(1);
      expect(reviewed.comments).toEqual([]);
      expect(logged(log, 'coordinator_head_pulls_unsure')).toEqual(doubt);
    }

    // A draft is dropped before the list is read, so it gets no note either.
    const draft = pullRequest();
    const draftGitHub = Object.assign(fakeGitHub(draft.number), { draft: true, otherPulls: [below()] });
    await draft.send('pull_request', draft.push(SHA_1));
    await runDurableObjectAlarm(draft.stub);
    expect(await workRows(draft.stub)).toMatchObject([{ status: 'dropped', note: 'pull request is a draft' }, { kind: 'draft_notice' }]);
    expect(draftGitHub.pullLists).toEqual([]);

    // A note that cannot be posted still holds the review, and the next event posts it.
    const failing = pullRequest();
    const failingGitHub = Object.assign(fakeGitHub(failing.number), { otherPulls: [{ number: first.number }], commentStatus: 403 });
    await failing.send('pull_request', failing.push(SHA_1));
    await runDurableObjectAlarm(failing.stub);
    expect(failingGitHub.dispatches).toEqual([]);
    expect(logged(log, 'coordinator_yielded_report_failed')).toMatchObject([{ reviewed: first.number, error: 'posting the note failed with 403' }]);
    // A post that throws is logged the same way and holds the review as well.
    log.mockClear();
    failingGitHub.commentStatus = 0;
    await failing.send('issue_comment', failing.comment('@manki review'));
    await runDurableObjectAlarm(failing.stub);
    expect(logged(log, 'coordinator_yielded_report_failed')).toMatchObject([{ reviewed: first.number, error: 'connection lost' }]);
    failingGitHub.commentStatus = 201;
    expect((await failing.stub.catchUp({ ...catchUp, number: failing.number }, SHA_1)).accepted).toBe(true);
    await runDurableObjectAlarm(failing.stub);
    // The two failed posts and the one that went through.
    expect(failingGitHub.comments).toHaveLength(3);
    expect(failingGitHub.dispatches).toEqual([]);
    expect((await workRows(failing.stub)).map((row) => row.status)).toEqual(['skipped', 'skipped', 'skipped']);
  });

  it('reviews a PR GitHub has not computed mergeability for after reading it twice more, with newer pushes merged in, and a clean one at once', async () => {
    const pr = pullRequest();
    const github = Object.assign(fakeGitHub(pr.number), { mergeable: [null], mergeableState: 'unknown' });
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toEqual([]);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'queued', merge_checks: 1 }]);
    expect(await runInDurableObject(pr.stub, (_instance, state) => state.storage.getAlarm())).toBe(Date.now() + 5_000);

    // The waiting review shows its queued check, so a thread reply arriving during the wait waits behind it, and a newer
    // push joins it and moves its check to the new head.
    expect(github.waitingChecks).toMatchObject([{ head_sha: SHA_1, status: 'queued', output: { title: 'Queued' } }]);
    advanceClock(2_000);
    await pr.send('pull_request_review', pr.review());
    await pr.send('pull_request_review_comment', pr.reply('Fixed'));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toEqual([]);
    expect(await pr.send('pull_request', pr.push(SHA_2))).toEqual({ accepted: true, effect: 'merged into work 1' });
    github.head = SHA_2;
    expect(await workRows(pr.stub)).toMatchObject([
      { kind: 'review', status: 'queued', head_sha: SHA_2 }, { kind: 'review_state', status: 'queued' }, { kind: 'thread', status: 'queued' },
    ]);

    advanceClock(3_000);
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ kind: 'review', status: 'queued', merge_checks: 2 }, { kind: 'review_state', status: 'queued' }, { kind: 'thread', status: 'queued' }]);
    expect(github.waitingChecks).toMatchObject([
      { head_sha: SHA_1, status: 'completed', conclusion: 'cancelled', output: { title: 'Superseded by a newer commit' } },
      { head_sha: SHA_2, status: 'queued', output: { title: 'Queued' } },
    ]);
    advanceClock(15_000);
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches.map((dispatch) => [dispatch.inputs.event, dispatch.inputs.head_sha])).toEqual([['pull_request', SHA_2]]);
    expect(github.waitingChecks).toHaveLength(2);
    expect(logged(log, 'coordinator_mergeability_pending')).toHaveLength(2);
    expect(github.comments).toEqual([]);

    const clean = pullRequest();
    const cleanGitHub = fakeGitHub(clean.number);
    await clean.send('pull_request', clean.push(SHA_1));
    await runDurableObjectAlarm(clean.stub);
    expect(cleanGitHub.dispatches).toHaveLength(1);
    expect(cleanGitHub.checkRuns).toEqual([]);
  });

  it.each([
    ['a label, in any case', { config: 'skip_labels: [dependencies]', labels: ['Dependencies'] }, 'label "Dependencies"'],
    ['an author who also pushed', { config: 'skip_authors: [renovate-bot]', author: 'Renovate-Bot', sender: 'renovate-bot' }, 'author Renovate-Bot'],
    ['a branch glob', { config: 'skip_branches: ["release/**"]', headRef: 'release/1.2/fix' }, 'branch release/1.2/fix'],
    ['a label on the default branch when the base branch has no config', { configAt: { main: 'skip_labels: [dependencies]' }, labels: ['dependencies'] }, 'label "dependencies"'],
    ['a label on the default branch when the base branch has a directory at the config path', {
      configReplyAt: { develop: [{ type: 'file', name: 'a.yml' }] }, configAt: { main: 'skip_labels: [dependencies]' }, labels: ['dependencies'],
    }, 'label "dependencies"'],
    ['a label on the default branch when the base branch has a symlink GitHub does not follow', {
      configReplyAt: { develop: { type: 'symlink', target: 'missing.yml', size: 11 } }, configAt: { main: 'skip_labels: [dependencies]' }, labels: ['dependencies'],
    }, 'label "dependencies"'],
  ])('skips a push review matching %s with a skipped check and no run', async (_case, change, rule) => {
    const pr = pullRequest();
    const { sender, ...pull } = { sender: 'octocat', ...change };
    const github = Object.assign(fakeGitHub(pr.number), pull, { baseRef: 'develop' });
    const push = pr.push(SHA_1);
    await pr.send('pull_request', { ...push, sender: { ...push.sender, login: sender } });
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toEqual([]);
    const fromDefault = 'configAt' in change;
    expect(github.configReads).toEqual(fromDefault ? ['develop', 'main'] : ['develop']);
    const where = fromDefault ? 'default branch, which applies because the base branch has none' : 'base branch';
    expect(github.checkRuns).toEqual([{
      name: 'Manki', head_sha: SHA_1, status: 'completed', conclusion: 'skipped',
      output: { title: 'Review skipped', summary: `This PR matches the skip rule for ${rule} in \`.manki.yml\` on the ${where}.` },
    }]);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'skipped', conclusion: 'skipped', note: `matches the skip rule for ${rule}` }]);
    // The cron and a late redelivery of the push leave a skipped head alone. It has no review, so marking the PR ready gets no approval check.
    expect(await pr.stub.catchUpState(SHA_1)).toBe('handled');
    for (const action of ['synchronize', 'ready_for_review']) {
      expect(await pr.send('pull_request', pr.push(SHA_1, action))).toEqual({ accepted: true, effect: 'head already reviewed or under review' });
    }
  });

  it.each([
    ['a listed author when someone else pushed', { config: 'skip_authors: [renovate-bot]', author: 'renovate-bot' }],
    ['a listed author whose push is no longer the head', { config: 'skip_authors: [renovate-bot]', author: 'renovate-bot', sender: 'renovate-bot', head: SHA_2 }],
    ['a label on a fork head', { config: 'skip_labels: [dependencies]', labels: ['dependencies'], headRepositoryId: 1 }],
    ['a branch on a fork head', { config: 'skip_branches: ["release/*"]', headRef: 'release/1', headRepositoryId: 1 }],
    ['rules that are not lists of non-empty strings', { config: 'skip_labels: dependencies\nskip_branches: ["feature"]' }],
    ['a config that does not parse', { config: 'skip_branches: [feature' }],
    // Only a missing base file falls back, so a broken one never takes the default branch's rules.
    ['a rule on the default branch when the base config does not parse', { config: 'skip_branches: [feature', configAt: { main: 'skip_labels: [dependencies]' }, labels: ['dependencies'], baseRef: 'develop' }],
    ['a rule on the default branch when the base config is too large for GitHub to send', {
      configReplyAt: { develop: { type: 'file', size: 2_000_000, encoding: 'none', content: '' } }, configAt: { main: 'skip_labels: [dependencies]' }, labels: ['dependencies'], baseRef: 'develop',
    }],
    ['no config', {}],
  ])('reviews a push matching %s', async (_case, change) => {
    const pr = pullRequest();
    const { sender, ...pull } = { sender: 'alice', ...change };
    const github = Object.assign(fakeGitHub(pr.number), pull);
    const push = pr.push(SHA_1);
    await pr.send('pull_request', { ...push, sender: { ...push.sender, login: sender } });
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(1);
    expect(github.checkRuns).toEqual([]);
  });

  it.each([
    ['its own PR that lists it as an author', { config: 'skip_authors: ["Dependabot[bot]"]', author: 'dependabot[bot]' }, 'author dependabot[bot]', 'synchronize'],
    ['a PR with a skip label', { config: 'skip_labels: [dependencies]', labels: ['dependencies'] }, 'label "dependencies"', 'opened'],
    ['a PR on a skip branch', { config: 'skip_branches: ["dependabot/**"]', headRef: 'dependabot/npm/yaml' }, 'branch dependabot/npm/yaml', 'ready_for_review'],
  ])('completes the skipped check for a bot\'s push to %s, with no run', async (_case, change, rule, action) => {
    const pr = pullRequest();
    const github = Object.assign(fakeGitHub(pr.number), change, { baseRef: 'develop' });
    await pr.send('pull_request', pr.botPush(SHA_1, action));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toEqual([]);
    expect(github.configReads).toEqual(['develop']);
    expect(github.checkRuns).toEqual([{
      name: 'Manki', head_sha: SHA_1, status: 'completed', conclusion: 'skipped',
      output: { title: 'Review skipped', summary: `This PR matches the skip rule for ${rule} in \`.manki.yml\` on the base branch.` },
    }]);
    expect(await workRows(pr.stub)).toMatchObject([{ kind: 'bot_push', status: 'skipped', conclusion: 'skipped', note: `matches the skip rule for ${rule}` }]);
    expect(await pr.stub.catchUpState(SHA_1)).toBe('handled');
    // A person can still ask for a review, and its check is created after the skipped one.
    await pr.send('issue_comment', pr.comment('@manki review'));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(1);
  });

  it.each([
    ['that matches no rule', { config: 'skip_authors: [renovate-bot]\nskip_labels: [dependencies]', author: 'dependabot[bot]' }, 'pushed by a bot'],
    ['to a person\'s PR that lists only the person', { config: 'skip_authors: [octocat]' }, 'pushed by a bot'],
    ['without a config', {}, 'pushed by a bot'],
    ['whose commit is no longer the head', { config: 'skip_labels: [dependencies]', labels: ['dependencies'], head: SHA_2 }, 'pushed by a bot, and no longer the head'],
    ['to a PR closed since', { config: 'skip_labels: [dependencies]', labels: ['dependencies'], prState: 'closed' }, 'pushed by a bot, and no longer the head'],
    ['to a draft', { config: 'skip_labels: [dependencies]', labels: ['dependencies'], draft: true }, 'pushed by a bot'],
    ['whose head already shows a Manki check', { config: 'skip_labels: [dependencies]', labels: ['dependencies'], reviewedHeads: [SHA_1] },
      'matches the skip rule for label "dependencies", no check added'],
    ['whose head a pull request with a lower number is reviewed for', { config: 'skip_labels: [dependencies]', labels: ['dependencies'], otherPulls: [{ number: 7 }] },
      'matches the skip rule for label "dependencies", no check added, #7 has the same head commit'],
  ])('starts no review and adds no check for a bot\'s push %s', async (_case, change, note) => {
    const pr = pullRequest();
    const github = Object.assign(fakeGitHub(pr.number), change);
    await pr.send('pull_request', pr.botPush(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toEqual([]);
    expect(github.checkRuns).toEqual([]);
    expect(github.comments).toEqual([]);
    expect(await workRows(pr.stub)).toMatchObject([{ kind: 'bot_push', status: 'skipped', note }]);
    expect(await pr.stub.catchUpState(SHA_1)).toBe('handled');
  });

  it('adds no skipped check for a bot\'s push over the check of a review, or while the checks of the head cannot be listed', async () => {
    const pr = pullRequest();
    const github = Object.assign(fakeGitHub(pr.number), { config: 'skip_labels: [dependencies]', labels: ['dependencies'] });
    await pr.send('issue_comment', pr.comment('@manki review'));
    await runDurableObjectAlarm(pr.stub);
    // The push waits behind the running review, which leaves its verdict on the head.
    await pr.send('pull_request', pr.botPush(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ kind: 'review', status: 'running' }, { kind: 'bot_push', status: 'queued' }]);
    github.reviewedHeads = [SHA_1];
    github.checkListStatus = 502;
    await pr.stub.runCompleted(key('d-review-end'), 9000, 'success');
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ kind: 'review', status: 'done' }, { kind: 'bot_push', status: 'queued', errors: 1 }]);
    github.checkListStatus = 200;
    advanceClock(backoff(0));
    await runDurableObjectAlarm(pr.stub);
    expect(github.checkRuns).toEqual([]);
    expect(await workRows(pr.stub)).toMatchObject([
      { kind: 'review', status: 'done' },
      { kind: 'bot_push', status: 'skipped', note: 'matches the skip rule for label "dependencies", no check added' },
    ]);
  });

  it('keeps judging a retried skip by the queued push, and applies skip rules and a pause only before the first dispatch attempt', async () => {
    const pr = pullRequest();
    const github = Object.assign(fakeGitHub(pr.number), { config: 'skip_authors: [renovate-bot]\nskip_labels: [dependencies]', author: 'renovate-bot' });
    const push = pr.push(SHA_1);
    await pr.send('pull_request', { ...push, sender: { ...push.sender, login: 'renovate-bot' } });
    // The config read fails while a writer's push moves the head on, so the retry no longer credits the bot with it.
    github.configStatus = 502;
    github.head = SHA_2;
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'queued', head_sha: SHA_1, errors: 1 }]);
    // The next try stores the newer head and fails to mint its dispatch token, so a retry must not see the bot's push.
    github.configStatus = 200;
    github.mintFailures = [{ permission: 'actions', reply: 502 }];
    advanceClock(backoff(0));
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'queued', head_sha: SHA_2, sender: '', attempts: 0 }]);
    github.dispatchStatuses = [502];
    advanceClock(backoff(1));
    await runDurableObjectAlarm(pr.stub);
    expect(github.checkRuns).toEqual([]);
    // A label or a Pause tick after a dispatch attempt skips nothing, since that attempt's run may have started.
    github.labels = ['dependencies'];
    github.permissions = { alice: 'write' };
    const settings = (pause: boolean) => ['---', 'Last reviewed `1111111` · head `1111111` · up to date',
      `- [${pause ? 'x' : ' '}] Pause automatic reviews <!-- manki-box:pause -->`, '<!-- manki-settings -->'].join('\n');
    await pr.send('issue_comment', issueCommentEvent(settings(true), {
      number: pr.number, action: 'edited', author: MANKI_AUTHOR, sender: { login: 'alice', type: 'User' }, previousBody: settings(false),
    }));
    await runDurableObjectAlarm(pr.stub);
    advanceClock(DISPATCH_BACKOFF_MS[0]);
    await runDurableObjectAlarm(pr.stub);
    expect(github.configReads).toHaveLength(3);
    expect(github.checkRuns).toEqual([]);
    expect(github.dispatches).toHaveLength(2);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running', head_sha: SHA_2 }, { kind: 'settings', status: 'done', note: 'paused' }]);
  });

  it('applies no skip rule to a review request, which only a push review reads', async () => {
    const pr = pullRequest();
    const github = Object.assign(fakeGitHub(pr.number), { config: 'skip_labels: [dependencies]', labels: ['dependencies'] });
    await pr.send('issue_comment', pr.comment('@manki review'));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(1);
    expect(github.configReads).toEqual([]);
  });

  it('answers a help command at once with Manki\'s command table and a thumbs-up, with no run, while a run holds the chat lane', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    await pr.send('issue_comment', pr.comment('@manki help'));
    await pr.send('pull_request_review_comment', pr.reply('@manki help'));
    await runDurableObjectAlarm(pr.stub);
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(1);
    // The text of `handleHelp` in manki `src/interaction.ts`, copied as written there, and the marker `withMarkers` appends.
    const mankiHelp = `| Command | What it does |\n|---|---|\n| \`/manki review\` | Reviews the head commit unless Manki's newest review of it is complete. Tick the review box in the settings block to review it again |\n| \`/manki explain [topic]\` | Explains something about this PR |\n| \`/manki check\` | Checks for open blocking threads and approves when there are none |\n| \`/manki dismiss [finding]\` | Dismisses a finding |\n| \`/manki remember <instruction>\` | Stores an instruction for future reviews |\n| \`/manki forget <text>\` | Removes a learning or suppression |\n| \`/manki allow @<login>\` | Lets an account without write access use Manki in this repository. Needs the \`maintain\` or \`admin\` role |\n| \`/manki disallow @<login>\` | Takes that back. Needs the \`maintain\` or \`admin\` role |\n| \`/manki allowed\` | Lists the accounts allowed to use Manki here, for anyone with write access or on that list |\n| \`/manki help\` | Shows this message |\n\n\`@manki-review\` works as the prefix too. A reply to a Manki review comment gets an answer in its thread.`;
    expect(HELP_REPLY).toBe(`${mankiHelp}\n\n<!-- manki -->`);
    expect(HELP_REPLY).not.toMatch(/@manki(?![\w-])/);
    expect(github.comments).toEqual([`${HELP_REPLY}\n<!-- manki-answered:1001 -->`, HELP_REPLY]);
    expect(github.thumbsUp).toEqual(['issues/1001', 'pulls/1001']);
    expect(github.reactions).toEqual(['issues/1001']);
    // The eyes reaction on the explain minted the token the replies reuse, which holds nothing else.
    expect(github.mints.filter((mint) => mint.permissions.issues)).toEqual([{ permissions: { issues: 'write', pull_requests: 'write' }, repository_ids: [REPOSITORY_ID] }]);
    expect((await workRows(pr.stub)).map((row) => [row.lane, row.status, row.note])).toEqual([
      ['chat', 'running', 'dispatched'], ['help', 'done', 'answered help'], ['help', 'done', 'answered help'],
    ]);
  });

  it('retries a help reply that failed to post', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.commentStatus = 502;
    await pr.send('issue_comment', pr.comment('@manki help'));
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'queued', errors: 1 }]);
    github.commentStatus = 201;
    advanceClock(backoff(0));
    await runDurableObjectAlarm(pr.stub);
    expect(github.comments).toHaveLength(2);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'done', note: 'answered help' }]);
  });

  /** Delivers a `pull_request` event of `pr` to `/webhook`, as one of a PR from a fork unless `payload` is given, and runs its alarm. */
  const deliver = async (pr: ReturnType<typeof pullRequest>, action: string, fields: Record<string, unknown> = {}, delivery?: string, payload?: WebhookPayload) => {
    const sent = payload ?? forkPullRequestEvent(action, { number: pr.number, ...fields });
    expect((await postWebhook({ event: 'pull_request', payload: sent, delivery })).status).toBe(202);
    await runDurableObjectAlarm(pr.stub);
  };
  const notices = async (pr: ReturnType<typeof pullRequest>) =>
    (await workRows(pr.stub)).filter((row) => row.kind === 'fork_notice').map((row) => [row.lane, row.status, row.note]);
  /** The notice of a PR whose head is the one `forkPullRequestEvent` names. */
  const FORK_NOTICE = forkNotice(HEAD_SHA, { id: FORK_AUTHOR.id, login: FORK_AUTHOR.login });
  /** The GitHub of a PR from the fork of `FORK_AUTHOR`, whose head is the one `forkPullRequestEvent` names. */
  const forkGitHub = (number: number) =>
    Object.assign(fakeGitHub(number), { head: HEAD_SHA, headRepositoryId: 999, author: FORK_AUTHOR.login, authorId: FORK_AUTHOR.id });
  const forkHead = (sha: string) => ({ head: { sha, repo: { full_name: 'mallory/manki' } } });
  /** `BLOCK_RE` of manki `src/settings.ts`, by which the Action reads, rewrites and removes a settings block. */
  const MANKI_BLOCK_RE = /(?:^|\n+)---\n(?:Last reviewed `([0-9a-f]+)`|Not reviewed yet) · head `([0-9a-f]+)` · ([^\n]*)\n((?:- \[[ xX]\] [^\n]*\n)*)<!-- manki-settings -->((?:\n<!-- [^\n]* -->)*)\s*$/;

  it('tells a PR from a fork once that it gets no automatic review, in a comment and never a check', async () => {
    const pr = pullRequest();
    const github = forkGitHub(pr.number);
    const opened = crypto.randomUUID();
    await deliver(pr, 'opened', {}, opened);
    // The block is what manki `renderSettingsBlock` returns for a PR without a review and with the again, deeper and auto boxes.
    expect(FORK_NOTICE).toBe([
      'This pull request comes from a fork, so Manki reviews only pushes by people with write access to this repository automatically. '
      + 'Someone with write access can tick a box at the end of this comment, or comment `/manki review`, to review the current commit. '
      + '**Review every push** reviews it now and again after each push to this pull request, whoever pushes.',
      '',
      'A maintainer can tick the next box instead. Manki then reviews every push by `@mallory` in this repository, and also acts on their replies and commands.',
      '',
      '<!-- manki-issue-box -->',
      '- [ ] Allow @mallory to use Manki in this repository <!-- manki-box:allow:71 -->',
      '',
      '<!-- manki-fork-notice -->',
      '',
      '---',
      'Not reviewed yet · head `aaaaaaa` · no automatic review',
      '- [ ] Review now <!-- manki-box:again -->',
      '- [ ] Deeper review <!-- manki-box:deeper -->',
      '- [ ] Review every push <!-- manki-box:auto -->',
      '<!-- manki-settings -->',
    ].join('\n'));
    // The Action reads the block as one of its own, and leaves the notice with its marker when it removes the block.
    expect(MANKI_BLOCK_RE.exec(FORK_NOTICE)?.slice(1, 4)).toEqual([undefined, 'aaaaaaa', 'no automatic review']);
    expect(FORK_NOTICE.replace(MANKI_BLOCK_RE, '')).toMatch(/<!-- manki-box:allow:71 -->\n\n<!-- manki-fork-notice -->$/);
    expect(github.comments).toEqual([FORK_NOTICE]);
    // The Worker looks the pusher up, reads the opt-in and the PR and posts the comment, and nothing else: no check, no status and no run.
    const comments = `/repos/${OWNER}/${REPO}/issues/${pr.number}/comments`;
    const mint = `/app/installations/${INSTALLATION_ID}/access_tokens`;
    const writes = vi.mocked(fetch).mock.calls.filter(([, init]) => (init?.method ?? 'GET') !== 'GET').map(([input]) => new URL(String(input)).pathname);
    expect(writes.filter((path) => path !== mint && path !== '/graphql')).toEqual([comments]);
    expect(github.mints.flatMap(({ permissions }) => Object.entries(permissions)).filter(([, level]) => level === 'write')).toEqual([['issues', 'write'], ['pull_requests', 'write']]);

    // A redelivery, a second ready for review, a push and a reopen post no second one. The push moves the head it names.
    github.issueComments.set(5005, github.comments[0]);
    await deliver(pr, 'opened', {}, opened);
    await deliver(pr, 'ready_for_review', { updated_at: '2030-01-02T00:00:00Z' });
    expect(github.issueComments.get(5005)).toBe(FORK_NOTICE);
    github.head = SHA_2;
    await deliver(pr, 'synchronize', forkHead(SHA_2));
    await deliver(pr, 'reopened');
    expect(github.comments).toHaveLength(1);
    expect(github.issueComments.get(5005)).toBe(FORK_NOTICE.replace('aaaaaaa', SHA_2.slice(0, 7)));
    expect(await notices(pr)).toEqual([['help', 'done', 'posted the fork notice'], ['help', 'skipped', 'fork notice already posted'], ['help', 'skipped', 'fork notice already posted']]);
    expect([github.checkRuns, github.waitingChecks, github.dispatches]).toEqual([[], [], []]);

    // A PR whose state is gone holds the notice among its comments, here without the block a review took, so it is not told again.
    const forgotten = pullRequest();
    const told = forkGitHub(forgotten.number);
    told.issueComments.set(1, FORK_NOTICE.replace(MANKI_BLOCK_RE, ''));
    told.issueComments.set(2, 'Why not a map?');
    told.commentAuthors.set(2, 'alice');
    await deliver(forgotten, 'ready_for_review');
    expect(told.comments).toEqual([]);
    expect(await notices(forgotten)).toEqual([['help', 'skipped', 'fork notice already posted']]);

    // A failed post is tried again. When GitHub stored the comment and only its reply was lost, the retry finds it.
    const flaky = pullRequest();
    const failing = Object.assign(forkGitHub(flaky.number), { commentStatus: 502 });
    await deliver(flaky, 'opened');
    expect(await workRows(flaky.stub)).toMatchObject([{ status: 'queued', errors: 1 }]);
    failing.commentStatus = 0;
    advanceClock(backoff(0));
    await runDurableObjectAlarm(flaky.stub);
    expect(await workRows(flaky.stub)).toMatchObject([{ status: 'queued', errors: 2 }]);
    failing.issueComments.set(5005, FORK_NOTICE);
    advanceClock(backoff(1));
    await runDurableObjectAlarm(flaky.stub);
    expect(failing.comments).toHaveLength(2);
    expect(await notices(flaky)).toEqual([['help', 'skipped', 'fork notice already posted']]);
  });

  it('posts no fork notice on a draft until it is marked ready, on a bot\'s PR, on a branch of the repository, without the opt-in or when GitHub refuses it', async () => {
    const draft = pullRequest();
    let github = forkGitHub(draft.number);
    await deliver(draft, 'opened', { draft: true });
    expect(await tableNames(draft.stub)).toEqual([]);
    await deliver(draft, 'ready_for_review');
    expect(github.comments).toEqual([FORK_NOTICE]);

    const bot = pullRequest();
    github = forkGitHub(bot.number);
    await deliver(bot, 'opened', { user: BOT_SENDER });
    expect(await tableNames(bot.stub)).toEqual([]);
    expect(github.comments).toEqual([]);

    // A PR on a branch of the repository is reviewed instead.
    const own = pullRequest();
    github = Object.assign(forkGitHub(own.number), { head: SHA_1, headRepositoryId: REPOSITORY_ID });
    await deliver(own, 'opened', {}, undefined, own.push(SHA_1, 'opened'));
    expect(github.comments).toEqual([]);
    expect(await workRows(own.stub)).toMatchObject([{ kind: 'review', status: 'running' }]);

    const plain = pullRequest();
    github = Object.assign(forkGitHub(plain.number), { workflows: { 'manki.yml': EVENT_WORKFLOW_YAML } });
    await deliver(plain, 'opened');
    expect(github.comments).toEqual([]);
    expect(await notices(plain)).toEqual([['help', 'skipped', 'not opted in: no Manki workflow runs on workflow_dispatch']]);

    const off = pullRequest();
    github = forkGitHub(off.number);
    setDispatchEnabled(false);
    await deliver(off, 'opened');
    setDispatchEnabled(true);
    expect(github.comments).toEqual([]);
    expect(await notices(off)).toEqual([['help', 'skipped', 'dispatch is not enabled']]);

    // A refusal, as on a locked PR, is not tried again. A later ready for review asks once more.
    const locked = pullRequest();
    github = Object.assign(forkGitHub(locked.number), { commentStatus: 403 });
    await deliver(locked, 'opened');
    expect(await notices(locked)).toEqual([['help', 'failed', 'posting the fork notice was refused with 403']]);
    github.commentStatus = 201;
    await deliver(locked, 'ready_for_review', { updated_at: '2030-01-02T00:00:00Z' });
    expect(github.comments).toEqual([FORK_NOTICE, FORK_NOTICE]);
    expect((await notices(locked)).at(-1)).toEqual(['help', 'done', 'posted the fork notice']);

    // The notice names the head, so a delivery whose head is no commit id posts nothing.
    const headless = pullRequest();
    github = forkGitHub(headless.number);
    await deliver(headless, 'opened', { head: { sha: '`x` <!-- manki-settings -->', repo: { full_name: 'mallory/manki' } } });
    expect(github.comments).toEqual([]);
    expect(await notices(headless)).toEqual([['help', 'skipped', 'the fork notice no longer applies']]);
  });

  it('starts one review of a fork PR for a writer\'s tick of a box in its notice, and puts back the tick of anyone else', async () => {
    const pr = pullRequest();
    const github = Object.assign(forkGitHub(pr.number), { head: SHA_1, permissions: { alice: 'write', bob: 'triage' } as Record<string, string> });
    await deliver(pr, 'opened', { head: { sha: SHA_1, repo: { full_name: 'mallory/manki' } } });
    const NOTICE = 5005;
    const notice = forkNotice(SHA_1, { id: FORK_AUTHOR.id, login: FORK_AUTHOR.login });
    expect(github.comments).toEqual([notice]);
    github.issueComments.set(NOTICE, github.comments[0]);
    /** Delivers an edit of the notice to `/webhook` and runs the alarm twice, so a review it queues starts. */
    const send = async (payload: WebhookPayload, delivery?: string) => {
      expect((await postWebhook({ event: 'issue_comment', payload, delivery })).status).toBe(202);
      await runDurableObjectAlarm(pr.stub);
      await runDurableObjectAlarm(pr.stub);
    };
    /** Returns the edit GitHub delivers when `sender` ticks the box labelled `label` in the notice. The PR's author is `mallory`. */
    const tick = (label: string, sender: string): WebhookPayload => {
      const before = github.issueComments.get(NOTICE)!;
      const after = before.replace(`- [ ] ${label}`, `- [x] ${label}`);
      github.issueComments.set(NOTICE, after);
      const payload = issueCommentEvent(after, {
        number: pr.number, action: 'edited', author: MANKI_AUTHOR, sender: { login: sender, type: 'User' }, previousBody: before, issueAuthor: 'mallory',
      });
      return { ...payload, comment: { ...payload.comment!, id: NOTICE } };
    };
    const state = async () => {
      const token = await oidcToken({ claims: { repository_id: String(REPOSITORY_ID), run_id: '9000' } });
      return (await postToken({ path: '/state', token, body: { owner: OWNER, repo: REPO, pr: pr.number } })).json() as Promise<Record<string, unknown>>;
    };

    // The PR's author and a collaborator without write access start nothing, and their tick is put back.
    for (const sender of ['mallory', 'bob']) {
      await send(tick('Review now', sender));
      await send(tick('Deeper review', sender));
      expect(github.issueComments.get(NOTICE)).toBe(notice);
    }
    expect(github.permissionReads).toEqual(['mallory', 'bob']);
    expect((await workRows(pr.stub)).slice(1).map((row) => [row.kind, row.status, row.note])).toEqual(
      Array.from({ length: 4 }, () => ['settings', 'skipped', 'commenter has no write access']),
    );
    expect([github.dispatches, github.checkRuns, github.waitingChecks]).toEqual([[], [], []]);
    expect(github.mints.flatMap((mint) => Object.keys(mint.permissions)).filter((name) => name === 'actions' || name === 'checks')).toEqual([]);

    // A writer's tick starts one review of the head, as the box of any settings block does. The run reads its mode from `/state`.
    const ticked = tick('Review now', 'alice');
    const delivery = crypto.randomUUID();
    await send(ticked, delivery);
    expect(github.dispatches.map((dispatch) => dispatch.inputs)).toEqual([
      { event: 'issue_comment', action: 'edited', pr: String(pr.number), comment_id: String(NOTICE), delivery_id: delivery },
    ]);
    expect(await state()).toMatchObject({ active: [{ kind: 'review', event: 'issue_comment.edited', head_sha: null, modes: ['again'], run_id: 9000 }], queue: [] });
    expect(github.issueComments.get(NOTICE)).toContain('\nNot reviewed yet · head `1111111` · Review now requested by `@alice`, starting…\n- [x] Review now <!-- manki-box:again -->\n');
    /** What a PR got from GitHub's side: its waiting checks, its other checks and the permissions of the tokens minted for it. */
    const granted = (from: typeof github) => ({
      waiting: from.waitingChecks.map(({ id: _id, external_id: _delivery, ...check }) => check),
      checks: from.checkRuns,
      tokens: [...new Set(from.mints.flatMap((mint) => Object.entries(mint.permissions).map(([name, level]) => `${name}: ${level}`)))].sort(),
    });
    const got = granted(github);
    expect(got).toMatchObject({ waiting: [{ head_sha: SHA_1, status: 'queued' }], checks: [] });

    // A redelivery starts nothing, under its own id or a new one, since the coordinator knows a delivery by its body too.
    const rows = (await workRows(pr.stub)).length;
    await send(ticked, delivery);
    await send(ticked);
    expect(github.dispatches).toHaveLength(1);
    expect(await workRows(pr.stub)).toHaveLength(rows);

    // Once that review ended, a tick of the notice's other box asks for one deeper review of the current head.
    await pr.stub.runCompleted(key('d-first-review'), 9000, 'success');
    github.head = SHA_2;
    await send(tick('Deeper review', 'alice'));
    expect(github.dispatches).toHaveLength(2);
    expect((await workRows(pr.stub)).filter((row) => row.kind === 'review').map((row) => [row.status, row.modes, row.run_head])).toEqual([
      ['done', '["again"]', SHA_1], ['running', '["deeper"]', SHA_2],
    ]);
    expect(await notices(pr)).toEqual([['help', 'done', 'posted the fork notice']]);

    // The tick got nothing a review command by the same writer does not get on a PR from a fork.
    const commanded = pullRequest();
    const plain = Object.assign(forkGitHub(commanded.number), { head: SHA_1, permissions: { alice: 'write' } as Record<string, string> });
    const alice = { login: 'alice', type: 'User' };
    const command = issueCommentEvent('/manki review', { number: commanded.number, author: alice, sender: alice, association: 'NONE', issueAuthor: 'mallory' });
    expect((await postWebhook({ event: 'issue_comment', payload: command })).status).toBe(202);
    await runDurableObjectAlarm(commanded.stub);
    expect(plain.dispatches).toHaveLength(1);
    expect(granted(plain)).toEqual({ ...got, tokens: expect.arrayContaining(got.tokens) });
  });

  describe('pushes to a PR from a fork', () => {
    /** Delivers a push of `sha` by `login` to `/webhook` and runs the alarm twice, so what it queues is handled. */
    const push = async (pr: ReturnType<typeof pullRequest>, github: ReturnType<typeof forkGitHub>, login: string, sha: string, action = 'synchronize') => {
      github.head = sha;
      const sender = { login, id: github.accounts[login]?.id ?? 99, type: 'User' };
      const payload = { ...forkPullRequestEvent(action, { number: pr.number, draft: github.draft, ...forkHead(sha), ...(action === 'opened' && { user: sender }) }), sender };
      const { status } = await postWebhook({ event: 'pull_request', payload });
      for (let i = 0; i < 2; i++) await runDurableObjectAlarm(pr.stub);
      return status;
    };
    /** Ticks or unticks the box labelled `label` in Manki's comment 5005 as `login`, and runs the alarm twice. */
    const toggle = async (pr: ReturnType<typeof pullRequest>, github: ReturnType<typeof forkGitHub>, login: string, label: string) => {
      const before = github.issueComments.get(5005)!;
      const after = before.replace(new RegExp(`- \\[([ x])\\] ${label}`), (_line, tick: string) => `- [${tick === 'x' ? ' ' : 'x'}] ${label}`);
      github.issueComments.set(5005, after);
      advanceClock(1000);
      const payload = issueCommentEvent(after, { number: pr.number, action: 'edited', author: MANKI_AUTHOR, sender: { login, type: 'User' }, previousBody: before });
      const updated_at = new Date().toISOString();
      expect((await postWebhook({ event: 'issue_comment', payload: { ...payload, comment: { ...payload.comment!, id: 5005, updated_at } } })).status).toBe(202);
      for (let i = 0; i < 2; i++) await runDurableObjectAlarm(pr.stub);
    };
    const reviews = async (pr: ReturnType<typeof pullRequest>) =>
      (await workRows(pr.stub)).filter((row) => row.kind === 'review').map((row) => [row.event, row.status, row.run_head ?? row.note]);
    const opened = async (writers: Record<string, string> = {}) => {
      const pr = pullRequest();
      return { pr, github: Object.assign(forkGitHub(pr.number), { permissions: writers }) };
    };

    it('reviews the pushes of a writer like those to a branch of the repository, and tells the PR about anyone else\'s', async () => {
      const { pr, github } = await opened({ walt: 'write' });
      await push(pr, github, 'walt', SHA_1, 'opened');
      expect(github.dispatches.map(({ inputs }) => [inputs.event, inputs.action])).toEqual([['pull_request', 'opened']]);
      expect(github.comments).toEqual([]);
      expect((await pr.stub.state()).settings).toEqual({ paused: false });
      await pr.stub.runCompleted(key('d-first'), 9000, 'success');

      await push(pr, github, 'mallory', SHA_2);
      expect(github.dispatches).toHaveLength(1);
      expect(github.comments).toEqual([forkNotice(SHA_2, { id: 99, login: 'mallory' })]);
      expect((await pr.stub.state()).settings).toEqual({ paused: false, auto: false });

      await push(pr, github, 'walt', SHA_3);
      expect(await reviews(pr)).toEqual([['pull_request.opened', 'done', SHA_1], ['pull_request.synchronize', 'running', SHA_3]]);
    });

    it('never starts a writer\'s review on a newer commit someone else pushed', async () => {
      const { pr, github } = await opened({ walt: 'write' });
      const sender = { login: 'walt', type: 'User' };
      const payload = { ...forkPullRequestEvent('synchronize', { number: pr.number, ...forkHead(SHA_1) }), sender };
      expect((await postWebhook({ event: 'pull_request', payload })).status).toBe(202);
      github.head = SHA_2;
      await runDurableObjectAlarm(pr.stub);
      expect(github.dispatches).toEqual([]);
      expect(await reviews(pr)).toEqual([['pull_request.synchronize', 'skipped', 'a newer commit was pushed to the fork']]);
    });

    it.each([
      ['started none', false, ['pull_request.synchronize', 'skipped', SHA_1]],
      ['did start a run', true, ['pull_request.synchronize', 'running', SHA_1]],
    ])('never retries a writer\'s review on a newer commit someone else pushed, when the failed dispatch %s', async (_label, ran, expected) => {
      const { pr, github } = await opened({ walt: 'write' });
      github.dispatchStatuses = [502];
      await push(pr, github, 'walt', SHA_1);
      expect(github.dispatches).toHaveLength(1);
      const { inputs } = github.dispatches[0];
      const display_title = `Manki ${inputs.event}.${inputs.action} on #${inputs.pr} (${inputs.delivery_id})`;
      if (ran) github.listedRuns = [{ id: 7001, display_title, created_at: new Date().toISOString(), actor: { login: 'manki-review[bot]' } }];
      await push(pr, github, 'mallory', SHA_2);
      advanceClock(DISPATCH_BACKOFF_MS[0]);
      for (let i = 0; i < 2; i++) await runDurableObjectAlarm(pr.stub);
      expect(github.dispatches).toHaveLength(1);
      expect(await reviews(pr)).toEqual([expected]);
      expect(github.comments).toEqual([forkNotice(SHA_2, { id: 99, login: 'mallory' })]);
    });

    it('tells the PR about someone else\'s push while writers\' reviews of older commits run and wait', async () => {
      const { pr, github } = await opened({ walt: 'write' });
      await push(pr, github, 'walt', SHA_1);
      await push(pr, github, 'walt', SHA_2);
      await push(pr, github, 'mallory', SHA_3);
      expect((await reviews(pr)).map(([, status]) => status)).toEqual(['running', 'queued']);
      expect(github.comments).toEqual([forkNotice(SHA_3, { id: 99, login: 'mallory' })]);

      await pr.stub.runCompleted(key('d-older'), 9000, 'success');
      await runDurableObjectAlarm(pr.stub);
      expect(github.dispatches).toHaveLength(1);
      expect((await reviews(pr)).at(-1)).toEqual(['pull_request.synchronize', 'skipped', 'a newer commit was pushed to the fork']);
    });

    it('reviews every push while Review every push is ticked, and none once it is unticked', async () => {
      const { pr, github } = await opened({ walt: 'write' });
      await push(pr, github, 'mallory', SHA_1, 'opened');
      github.issueComments.set(5005, github.comments[0]);
      // The author cannot tick it.
      await toggle(pr, github, 'mallory', 'Review every push');
      expect(github.issueComments.get(5005)).toBe(github.comments[0]);
      expect(github.dispatches).toEqual([]);

      await toggle(pr, github, 'walt', 'Review every push');
      expect(github.dispatches).toHaveLength(1);
      await pr.stub.runCompleted(key('d-ticked'), 9000, 'success');
      await push(pr, github, 'mallory', SHA_2);
      expect((await reviews(pr)).at(-1)).toEqual(['pull_request.synchronize', 'running', SHA_2]);
      await pr.stub.runCompleted(key('d-pushed'), 9001, 'success');

      // The box gives the author no other right.
      await pr.send('issue_comment', issueCommentEvent('/manki explain', { number: pr.number, association: 'NONE', sender: FORK_AUTHOR, author: FORK_AUTHOR }));
      await runDurableObjectAlarm(pr.stub);
      expect(github.dispatches).toHaveLength(2);

      await toggle(pr, github, 'walt', 'Review every push');
      await push(pr, github, 'mallory', SHA_3);
      expect(github.dispatches).toHaveLength(2);
      expect(github.issueComments.get(5005)).toContain(`head \`${SHA_3.slice(0, 7)}\` · no automatic review`);
    });

    it('reviews the PR and the author\'s later pushes at once when a maintainer ticks the allow box in the notice', async () => {
      const { pr, github } = await opened({ walt: 'write', maya: 'maintain' });
      github.accounts = { nell: { id: 81 } };
      Object.assign(github, { author: 'nell', authorId: 81 });
      await push(pr, github, 'nell', SHA_1, 'opened');
      github.issueComments.set(5005, github.comments[0]);
      await toggle(pr, github, 'walt', 'Allow @nell');
      expect(github.issueComments.get(5005)).toBe(github.comments[0]);
      expect(github.dispatches).toEqual([]);

      await toggle(pr, github, 'maya', 'Allow @nell');
      expect(github.dispatches.map(({ inputs }) => [inputs.event, inputs.action])).toEqual([['pull_request', 'synchronize']]);
      await pr.stub.runCompleted(key('d-allowed'), 9000, 'success');
      await push(pr, github, 'nell', SHA_2);
      expect(await reviews(pr)).toEqual([['pull_request.synchronize', 'done', SHA_1], ['pull_request.synchronize', 'running', SHA_2]]);
      await RUNTIME_ENV.RECONCILER.getByName(RECONCILER_NAME).disallowAccount(REPOSITORY_ID, { id: 81, login: 'nell' });
    });

    it('drops an outsider\'s push to a draft, and fails a delivery whose sender cannot be looked up', async () => {
      const { pr, github } = await opened();
      github.draft = true;
      expect(await push(pr, github, 'mallory', SHA_1)).toBe(202);
      expect(await tableNames(pr.stub)).toEqual([]);
      const failing = vi.spyOn(Reconciler.prototype, 'isAllowedAccount').mockRejectedValue(new Error('storage is gone'));
      try {
        expect(await push(pr, github, 'mallory', SHA_2)).toBe(500);
      } finally {
        failing.mockRestore();
      }
      expect(await tableNames(pr.stub)).toEqual([]);
    });
  });

  describe('draft notice', () => {
    const DRAFT_NOTICE = draftNotice(SHA_1);
    /** Delivers a push of `sha` to a draft, and runs the alarm twice, so the notice it queues is handled. */
    const pushDraft = async (pr: ReturnType<typeof pullRequest>, github: ReturnType<typeof fakeGitHub>, sha: string, action?: string) => {
      github.head = sha;
      await pr.send('pull_request', pr.push(sha, action));
      await runDurableObjectAlarm(pr.stub);
      await runDurableObjectAlarm(pr.stub);
    };
    const draftNotices = async (pr: ReturnType<typeof pullRequest>) =>
      (await workRows(pr.stub)).filter((row) => row.kind === 'draft_notice').map((row) => [row.lane, row.status, row.note]);
    const posted = ['help', 'done', 'posted the draft notice'];
    const already = ['help', 'skipped', 'draft notice already posted'];

    it('tells a draft once that it is not reviewed, in a comment with the review boxes and never a check, and then keeps its head', async () => {
      const pr = pullRequest();
      const github = Object.assign(fakeGitHub(pr.number), { draft: true });
      await pushDraft(pr, github, SHA_1, 'opened');
      expect(DRAFT_NOTICE.split('\n').slice(1)).toEqual([
        '', '<!-- manki-draft-notice -->', '', '---',
        'Not reviewed yet · head `1111111` · draft, not reviewed automatically',
        '- [ ] Deeper review <!-- manki-box:deeper -->',
        '- [ ] Review this draft <!-- manki-box:draft -->',
        '- [ ] Review every push <!-- manki-box:auto -->',
        '<!-- manki-settings -->',
      ]);
      // The Action reads the block as one of its own, and leaves the notice with its marker when it removes the block.
      expect(DRAFT_NOTICE.replace(MANKI_BLOCK_RE, '')).toMatch(/after each push\.\n\n<!-- manki-draft-notice -->$/);
      expect(github.comments).toEqual([DRAFT_NOTICE]);

      // A later push only moves the head of the notice, also when the coordinator's record of it is gone.
      github.issueComments.set(5005, DRAFT_NOTICE);
      await pushDraft(pr, github, SHA_2);
      expect(github.issueComments.get(5005)).toBe(draftNotice(SHA_2));
      // A notice that was deleted is not posted again.
      github.issueComments.delete(5005);
      await pushDraft(pr, github, SHA_3);
      expect(github.comments).toHaveLength(1);
      expect(await draftNotices(pr)).toEqual([posted, already, already]);
      expect([github.checkRuns, github.waitingChecks, github.dispatches]).toEqual([[], [], []]);
    });

    it('puts the draft boxes into a settings comment the PR already has, and passes over one still in progress', async () => {
      const block = (status: string, sha: string, lines: string[]) => ['**Review complete**', '<!-- manki-bot -->', '', '---',
        `Last reviewed \`1111111\` · head \`${sha.slice(0, 7)}\` · ${status}`, ...lines, '<!-- manki-settings -->', '<!-- manki-answered:7 -->'].join('\n');
      const pause = '- [x] Pause automatic reviews <!-- manki-box:pause -->';
      const draftLines = ['- [ ] Review this draft <!-- manki-box:draft -->', '- [ ] Review every push <!-- manki-box:auto -->'];
      const pr = pullRequest();
      const github = Object.assign(fakeGitHub(pr.number), { draft: true });
      github.issueComments.set(7, block('up to date', SHA_1, [pause]));
      await pushDraft(pr, github, SHA_2);
      expect(github.issueComments.get(7)).toBe(block('draft, not reviewed automatically', SHA_2, [pause, ...draftLines]));
      // A tick of Review every push the coordinator no longer holds, as after its storage was deleted, is cleared.
      github.issueComments.set(7, github.issueComments.get(7)!.replace('[ ] Review every', '[x] Review every'));
      await pushDraft(pr, github, SHA_3);
      expect(github.issueComments.get(7)).toBe(block('draft, not reviewed automatically', SHA_3, [pause, ...draftLines]));
      const running = block('review running', SHA_3, [pause]).replace('Review complete', 'Review in progress');
      github.issueComments.set(8, running);
      await pushDraft(pr, github, SHA_4);
      expect(github.issueComments.get(8)).toBe(running);
      expect(github.issueComments.get(7)).toBe(block('draft, not reviewed automatically', SHA_4, [pause, ...draftLines]));
      expect(github.comments).toEqual([]);

      // With nothing but the progress comment of a run that died, the draft is told.
      const died = pullRequest();
      const left = Object.assign(fakeGitHub(died.number), { draft: true });
      left.issueComments.set(8, running);
      await pushDraft(died, left, SHA_1);
      expect(left.issueComments.get(8)).toBe(running);
      expect(left.comments).toEqual([DRAFT_NOTICE]);
      expect(await draftNotices(died)).toEqual([posted]);
    });

    it.each([
      ['a bot opened', { authorType: 'Bot' }],
      ['a skip rule matches', { config: 'skip_labels: [wip]', labels: ['wip'] }],
      ['gets no automatic review once ready', { config: 'auto_review: false' }],
      ['has an unreadable base config', { config: '- no mapping' }],
      ['is reviewed as a draft', { config: 'drafts: review' }],
    ])('posts no notice on a draft that %s, and offers it no box', async (_case, change) => {
      const pr = pullRequest();
      const github = Object.assign(fakeGitHub(pr.number), { draft: true }, change);
      await pushDraft(pr, github, SHA_1, 'opened');
      expect(github.comments).toEqual([]);
      expect(await draftNotices(pr)).toEqual([]);
      expect((await pr.stub.state()).settings).toEqual({ paused: false });
    });

    it('tries a failed post again, gives up on a refused one, and posts nothing once a review was asked for', async () => {
      const pr = pullRequest();
      const github = Object.assign(fakeGitHub(pr.number), { draft: true, commentStatus: 502 });
      await pushDraft(pr, github, SHA_1, 'opened');
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ kind: 'draft_notice', status: 'queued', errors: 1 });
      github.commentStatus = 403;
      advanceClock(backoff(0));
      await runDurableObjectAlarm(pr.stub);
      expect(await draftNotices(pr)).toEqual([['help', 'failed', 'posting the draft notice was refused with 403']]);

      const asked = pullRequest();
      const other = Object.assign(fakeGitHub(asked.number), { draft: true, commentStatus: 502 });
      await pushDraft(asked, other, SHA_1, 'opened');
      await asked.send('issue_comment', asked.comment('/manki review'));
      other.commentStatus = 201;
      advanceClock(backoff(0));
      await runDurableObjectAlarm(asked.stub);
      expect(other.comments).toHaveLength(1);
      expect(await draftNotices(asked)).toEqual([['help', 'skipped', 'the draft notice no longer applies']]);
    });

    it.each([
      ['is marked ready', { draft: false }],
      ['is closed', { prState: 'closed' }],
      ['has a newer head', { head: SHA_2 }],
    ])('writes nothing when the PR %s while a failed notice waits for its retry', async (_case, change) => {
      const pr = pullRequest();
      const github = Object.assign(fakeGitHub(pr.number), { draft: true, commentStatus: 502 });
      await pushDraft(pr, github, SHA_1, 'opened');
      const settings = `Text\n\n---\nLast reviewed \`1111111\` · head \`1111111\` · up to date\n- [ ] Review again <!-- manki-box:again -->\n<!-- manki-settings -->`;
      github.issueComments.set(7, settings);
      Object.assign(github, { commentStatus: 201 }, change);
      advanceClock(backoff(0));
      await runDurableObjectAlarm(pr.stub);
      expect(github.comments).toHaveLength(1);
      expect(github.issueComments.get(7)).toBe(settings);
      expect(await draftNotices(pr)).toEqual([['help', 'skipped', 'the draft notice no longer applies']]);
    });

    it('writes nothing when the head was reviewed while a failed notice waits for its retry', async () => {
      const pr = pullRequest();
      const github = Object.assign(fakeGitHub(pr.number), { draft: true, commentStatus: 502 });
      await pushDraft(pr, github, SHA_1, 'opened');
      await pr.send('issue_comment', pr.comment('/manki review'));
      await runDurableObjectAlarm(pr.stub);
      await pr.stub.runCompleted(key('d-reviewed'), 9000, 'success');
      github.commentStatus = 201;
      advanceClock(backoff(0));
      await runDurableObjectAlarm(pr.stub);
      expect(github.comments).toHaveLength(1);
      expect(await draftNotices(pr)).toEqual([['help', 'skipped', 'the draft notice no longer applies']]);
    });
  });

  it('looks up a commenter the payload does not show as a writer, and skips their comment without write access', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.permissions = { bob: 'write', mallory: 'triage' };
    const by = (login: string, association: string, body: string, action = 'created', author = login) => ({
      ...issueCommentEvent(body, { number: pr.number, action, association, sender: { login, type: 'User' }, author: { login: author, type: 'User' } }),
    });
    const run = async (event: string, payload: WebhookPayload) => {
      await pr.send(event, payload);
      await runDurableObjectAlarm(pr.stub);
    };
    await run('issue_comment', by('alice', 'NONE', '@manki explain'));
    await run('issue_comment', by('alice', 'NONE', '@manki help'));
    await run('pull_request_review_comment', reviewCommentEvent('Fixed', { in_reply_to_id: 1, author_association: 'NONE' }, 'created', { number: pr.number }));
    await run('issue_comment', by('mallory', 'COLLABORATOR', '@manki explain more', 'edited', 'carol'));
    await run('pull_request_review', reviewEvent('submitted', { author_association: 'NONE' }, { number: pr.number }));
    // Ticking the issue box in Manki's finding is an edit by someone else, so the editor is looked up too.
    const finding = '- [ ] Create an issue for this <!-- manki-box:issue:src/a.ts:3:3:Off-by-one -->';
    await run('pull_request_review_comment', {
      ...reviewCommentEvent(finding.replace('[ ]', '[x]'), { user: MANKI_AUTHOR }, 'edited', { number: pr.number }),
      sender: { login: 'mallory', type: 'User' },
      changes: { body: { from: finding } },
    });
    // A command in a review thread is refused the same way.
    const erin = { login: 'erin', type: 'User' };
    const threadCommand = (body: string) => ({
      ...reviewCommentEvent(body, { user: erin, author_association: 'NONE' }, 'created', { number: pr.number }), sender: erin,
    });
    await run('pull_request_review_comment', threadCommand('@manki explain'));
    await run('pull_request_review_comment', threadCommand('@manki dismiss'));
    expect(github.dispatches).toEqual([]);
    // Each sender of a command is told once why it does nothing, with a link to the comment. A plain thread reply and an
    // edit of someone else's comment get no reply.
    const reply = (login: string, anchor: string) => `@${login} Manki takes commands only from people with write access to this repository, so it did not act on [your comment](https://github.com/${OWNER}/${REPO}/issues/${pr.number}#${anchor}${COMMENT_ID}). Someone with write access can post the command instead.`;
    // GitHub needs `pull_requests: write` to comment on a PR, and no answer marker keeps a writer's later edit of the
    // refused comment working.
    expect(github.comments).toEqual([reply('alice', 'issuecomment-'), reply('erin', 'discussion_r')]);
    expect(github.mints.filter((mint) => mint.permissions.issues === 'write').map((mint) => mint.permissions.pull_requests)).toEqual(['write']);
    expect((await workRows(pr.stub)).map((row) => [row.kind, row.status, row.note])).toEqual([
      ['comment', 'skipped', 'commenter has no write access'],
      ['help', 'skipped', 'commenter has no write access'],
      ['thread', 'skipped', 'commenter has no write access'],
      ['comment', 'skipped', 'commenter has no write access'],
      ['review_state', 'skipped', 'commenter has no write access'],
      ['thread', 'skipped', 'commenter has no write access'],
      ['thread', 'skipped', 'commenter has no write access'],
      ['thread', 'skipped', 'commenter has no write access'],
    ]);

    // An org member GitHub shows as a contributor has write access by the lookup. A collaborator needs no lookup.
    await run('issue_comment', by('bob', 'CONTRIBUTOR', '@manki explain'));
    await pr.stub.runCompleted(key('d-bob'), 9000, 'success');
    await run('issue_comment', by('dave', 'COLLABORATOR', '@manki explain again'));
    expect(github.dispatches).toHaveLength(2);
    // A writer's tick of the issue box is dispatched as the edit of Manki's comment.
    await run('pull_request_review_comment', {
      ...reviewCommentEvent(finding.replace('[ ]', '[x]'), { user: MANKI_AUTHOR }, 'edited', { number: pr.number }),
      sender: { login: 'bob', type: 'User' },
      changes: { body: { from: finding } },
    });
    expect(github.dispatches.map((dispatch) => [dispatch.inputs.event, dispatch.inputs.action])).toEqual([
      ['issue_comment', 'created'], ['issue_comment', 'created'], ['pull_request_review_comment', 'edited'],
    ]);
    // Each login is looked up once and reused for a few minutes.
    expect(github.permissionReads).toEqual(['alice', 'mallory', 'erin', 'bob']);
    expect(github.mints).toContainEqual({ permissions: { metadata: 'read' }, repository_ids: [REPOSITORY_ID] });
  });

  it('runs replies, thread changes and reviews on a PR from a fork for a writer, and none of them for its author without write access', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.permissions = { frida: 'write' };
    const from = (login: string) => {
      const user = { login, type: 'User' };
      const fork = { ...forkPullRequestEvent('x').pull_request, number: pr.number, state: 'open', user: { login: 'mallory', type: 'User' } };
      const on = (payload: WebhookPayload): WebhookPayload => ({ ...payload, pull_request: fork, sender: user });
      return [
        ['pull_request_review_comment', on(reviewCommentEvent('Fixed', { in_reply_to_id: 1, user, author_association: 'NONE' }))],
        ['pull_request_review_thread', on(reviewThreadEvent('resolved'))],
        ['pull_request_review', on(reviewEvent('submitted', { user, author_association: 'NONE' }))],
      ] as const;
    };
    for (const [event, payload] of from('mallory')) {
      await pr.send(event, payload);
      await runDurableObjectAlarm(pr.stub);
    }
    expect(github.dispatches).toEqual([]);
    expect((await workRows(pr.stub)).map((row) => [row.kind, row.status, row.note])).toEqual([
      ['thread', 'skipped', 'commenter has no write access'],
      ['review_state', 'skipped', 'commenter has no write access'],
      ['review_state', 'skipped', 'commenter has no write access'],
    ]);
    expect(github.comments).toEqual([]);

    const [[event, reply], [resolved, resolution], [submitted, review]] = from('frida');
    await pr.send(event, reply);
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches.map(({ inputs }) => [inputs.event, inputs.action])).toEqual([['pull_request_review_comment', 'created']]);
    // The outsider's thread change waits behind that run, and the writer's takes it over, so the check still runs.
    for (const payload of [from('mallory')[1][1], resolution]) {
      expect((await postWebhook({ event: resolved, payload })).status).toBe(202);
    }
    expect((await workRows(pr.stub)).at(-1)).toMatchObject({ kind: 'review_state', status: 'queued', sender: 'frida', writer: 1 });
    await pr.stub.runCompleted(key('d-reply'), 9000, 'success');
    await runDurableObjectAlarm(pr.stub);
    await pr.stub.runCompleted(key('d-resolved'), 9001, 'success');
    await pr.send(submitted, review);
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches.slice(1).map(({ inputs }) => [inputs.event, inputs.action])).toEqual([
      ['pull_request_review_thread', 'resolved'], ['pull_request_review', 'submitted'],
    ]);
  });

  it('tries a command again when the allow list cannot be read, and posts no refusal for it', async () => {
    const pr = pullRequest();
    const github = Object.assign(fakeGitHub(pr.number), { accounts: { olga: { id: 61 } } as Record<string, { id: number }> });
    const user = { login: 'olga', id: 61, type: 'User' };
    const payload = issueCommentEvent('/manki explain', { number: pr.number, association: 'NONE', sender: user, author: user });
    const failing = vi.spyOn(Reconciler.prototype, 'isAllowedAccount').mockRejectedValue(new Error('storage is gone'));
    try {
      expect((await postWebhook({ event: 'issue_comment', payload })).status).toBe(202);
      await runDurableObjectAlarm(pr.stub);
    } finally {
      failing.mockRestore();
    }
    expect(await workRows(pr.stub)).toMatchObject([{ kind: 'comment', status: 'queued', errors: 1 }]);
    expect(github.comments).toEqual([]);
    // The webhook handler and the coordinator each failed to read it.
    expect(logged(log, 'allow_list_check_failed').map((line) => [line.sender, line.error])).toEqual(Array(2).fill(['olga', 'Error: storage is gone']));
    // Once the list reads again, the command of an allowed account runs.
    await RUNTIME_ENV.RECONCILER.getByName(RECONCILER_NAME).allowAccount(REPOSITORY_ID, { id: 61, login: 'olga' }, 'maya');
    advanceClock(backoff(0));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(1);
    expect(github.comments).toEqual([]);
    // The list is shared by every test of the repository.
    await RUNTIME_ENV.RECONCILER.getByName(RECONCILER_NAME).disallowAccount(REPOSITORY_ID, { id: 61, login: 'olga' });
  });

  it('lets a maintainer allow an account by the box in the refusal or by command, which then counts as a writer until disallowed', async () => {
    const pr = pullRequest();
    const github = Object.assign(fakeGitHub(pr.number), {
      permissions: { maya: 'maintain', wes: 'write' } as Record<string, string>,
      accounts: { otto: { id: 31 }, pia: { id: 41 }, 'ci-app': { id: 51, type: 'Bot' } } as Record<string, { id: number; type?: string }>,
    });
    const user = (login: string, id = github.accounts[login]?.id) => ({ login, id, type: 'User' });
    let commentId = 7000;
    /** Delivers a new comment by `login` to `/webhook` and runs the alarm. Each comment has an id of its own. */
    const comment = async (login: string, body: string, id?: number) => {
      const payload = issueCommentEvent(body, { number: pr.number, association: 'NONE', sender: user(login, id), author: user(login, id) });
      expect((await postWebhook({ event: 'issue_comment', payload: { ...payload, comment: { ...payload.comment!, id: ++commentId } } })).status).toBe(202);
      await runDurableObjectAlarm(pr.stub);
    };
    const REFUSAL = 5005;
    /** Delivers `login`'s tick of the allow box in Manki's comment `id`, the refusal reply by default, and runs the alarm. */
    const tick = async (login: string, id = REFUSAL) => {
      const before = github.issueComments.get(id)!;
      const after = before.replace('- [ ] Allow', '- [x] Allow');
      github.issueComments.set(id, after);
      const payload = issueCommentEvent(after, { number: pr.number, action: 'edited', author: MANKI_AUTHOR, sender: user(login), previousBody: before });
      expect((await postWebhook({ event: 'issue_comment', payload: { ...payload, comment: { ...payload.comment!, id } } })).status).toBe(202);
      await runDurableObjectAlarm(pr.stub);
    };
    const lastNote = async () => (await workRows(pr.stub)).at(-1)?.note;
    const answer = (text: string) => `${text}\n<!-- manki-answered:${commentId} -->`;

    // A refused command gets the box that allows its sender.
    await comment('otto', '/manki explain');
    const refusal = `@otto Manki takes commands only from people with write access to this repository, so it did not act on [your comment](https://github.com/${OWNER}/${REPO}/issues/${pr.number}#issuecomment-7001). Someone with write access can post the command instead. A maintainer can allow you to use Manki here with the box below.`;
    // The refusal carries no answer marker, so a writer's later edit of the comment still runs it.
    expect(github.comments).toEqual([`${refusal}\n\n<!-- manki-issue-box -->\n- [ ] Allow @otto to use Manki in this repository <!-- manki-box:allow:31 -->\n${REFUSAL_MARKER}`]);
    github.issueComments.set(REFUSAL, github.comments[0]);

    // A maintainer's tick counts only in the refusal reply, and only for an account this PR refused. A box in another
    // comment of Manki's, and one naming an account never refused here, are put back and allow nothing.
    const [OTHER, UNREFUSED] = [5006, 5007];
    github.issueComments.set(OTHER, allowBox(31, 'otto'));
    github.issueComments.set(UNREFUSED, `${allowBox(41, 'pia')}\n${REFUSAL_MARKER}`);
    for (const id of [OTHER, UNREFUSED]) {
      const before = github.issueComments.get(id);
      await tick('maya', id);
      expect(github.issueComments.get(id)).toBe(before);
    }
    expect((await workRows(pr.stub)).slice(-2).map((row) => [row.status, row.note])).toEqual([
      ['skipped', 'the box is not in a message that offers it'], ['skipped', 'the box names no account this PR refused'],
    ]);
    // A box whose label names one refused account and whose id names another is put back too.
    await comment('pia', '/manki explain');
    const MISMATCH = 5008;
    github.issueComments.set(MISMATCH, `${allowBox(41, 'Otto')}\n${REFUSAL_MARKER}`);
    await tick('maya', MISMATCH);
    expect(github.issueComments.get(MISMATCH)).toBe(`${allowBox(41, 'Otto')}\n${REFUSAL_MARKER}`);
    expect(await lastNote()).toBe('the box names no account this PR refused');

    // A tick by the account itself, or by a writer without the maintain role, is put back and allows nothing.
    for (const login of ['otto', 'wes']) {
      await tick(login);
      expect(github.issueComments.get(REFUSAL)).toBe(github.comments[0]);
    }
    expect((await workRows(pr.stub)).slice(5).map((row) => [row.kind, row.status, row.note])).toEqual([
      ['access', 'skipped', 'commenter has no write access'], ['access', 'skipped', 'ticker lacks the maintain role'],
    ]);
    // A maintainer's tick allows the account, and the box stays ticked.
    await tick('maya');
    expect(await lastNote()).toBe('allowed otto');
    expect(github.issueComments.get(REFUSAL)).toContain('- [x] Allow @otto');

    // The allowed account's command counts as a writer's: it gets the eyes reaction and its run. The webhook handler
    // reuses its earlier "not allowed" answer for 5 minutes, so only a comment after that gets the reaction.
    advanceClock(5 * MINUTE + 1);
    await comment('otto', '/manki explain');
    expect(github.dispatches.map((dispatch) => dispatch.inputs.comment_id)).toEqual(['7003']);
    expect(github.reactions).toEqual(['issues/7003']);
    await pr.stub.runCompleted(key('d-otto'), 9000, 'success');

    // It may list the allowed accounts, but never change the list, since it holds no maintain role.
    await comment('otto', '/manki allowed');
    expect(github.comments.at(-1)).toBe(answer([
      'These accounts may use Manki in this repository besides those with write access:', '',
      '| Account | Allowed by | Allowed on |', '|---|---|---|', '| `@otto` | `@maya` | 2030-01-01 |',
    ].join('\n')));
    await comment('otto', '/manki allow @pia');
    expect(github.comments.at(-1)).toBe(answer('Only people with the maintain or admin role can change who may use Manki in this repository, so this command changed nothing.'));
    expect(await lastNote()).toBe('commenter lacks the maintain role');

    // A maintainer allows an account by command, also before its first command, and only a person's account.
    // The reply is the same whether the list changed or not, so a retry after a failed post says what a clean run says.
    const allowed = () => answer('`@pia` can use Manki in this repository. `/manki disallow @pia` takes that back.');
    github.commentStatus = 502;
    await comment('maya', '/manki allow @Pia');
    expect((await workRows(pr.stub)).at(-1)).toMatchObject({ status: 'queued', errors: 1 });
    github.commentStatus = 201;
    advanceClock(backoff(0));
    await runDurableObjectAlarm(pr.stub);
    expect(github.comments.slice(-2)).toEqual([allowed(), allowed()]);
    expect(await lastNote()).toBe('pia was already allowed');
    await comment('maya', '/manki allow @pia again');
    expect(github.comments.at(-1)).toBe(allowed());
    await comment('maya', '/manki allow @ci-app');
    expect(github.comments.at(-1)).toBe(answer('`@ci-app` is no person\'s account on GitHub, so it cannot be allowed.'));
    await comment('maya', '/manki allow');
    expect(github.comments.at(-1)).toBe(answer('Name the account, as in `/manki allow @name`.'));

    // A renamed account stays allowed by its id, and the list shows its new login.
    await comment('pia-renamed', '/manki explain', 41);
    expect(github.dispatches).toHaveLength(2);
    await pr.stub.runCompleted(key('d-pia'), 9001, 'success');

    // Only disallow removes an account. Its next command is refused, and it was told why once already.
    await comment('maya', '/manki disallow @otto');
    expect([github.comments.at(-1), await lastNote()]).toEqual([answer('`@otto` is not on the allow list of this repository.'), 'disallowed otto']);
    await comment('maya', '/manki disallow @otto');
    expect([github.comments.at(-1), await lastNote()]).toEqual([answer('`@otto` is not on the allow list of this repository.'), 'otto was not allowed']);
    const replies = github.comments.length;
    await comment('otto', '/manki explain');
    expect([github.dispatches.length, github.comments.length, await lastNote()]).toEqual([2, replies, 'commenter has no write access']);
    await comment('maya', '/manki allowed');
    expect(github.comments.at(-1)).toContain('\n| `@pia-renamed` | `@maya` | 2030-01-01 |\n');
    expect(github.comments.at(-1)).not.toContain('otto');
    expect(logged(log, 'allow_list_added').map((line) => [line.login, line.allowed_by])).toEqual([['otto', 'maya'], ['pia', 'maya']]);
    // GitHub takes a comment on a pull request only with `pull_requests: write`, so every token that may post holds it.
    const posting = github.mints.filter((mint) => mint.permissions.issues === 'write');
    expect(posting.length).toBeGreaterThan(0);
    expect(posting.filter((mint) => mint.permissions.pull_requests !== 'write')).toEqual([]);
  });

  describe('waiting check', () => {
    const WAITING = {
      id: 500, head_sha: SHA_1, status: 'queued', external_id: 'd-push',
      output: { title: 'Waiting for a runner', summary: 'Manki started the review run for `1111111`. It begins when GitHub Actions gives the run a runner.' },
    };
    /** Asks `/token` as run `run` does, with the body's extra fields. */
    const ask = async (extra: Record<string, unknown> = {}, run = 9000) => {
      const workflow_ref = `${OWNER}/${REPO}/.github/workflows/manki-dispatch.yml@refs/heads/main`;
      const token = await oidcToken({ claims: { repository_id: String(REPOSITORY_ID), workflow_ref, run_id: String(run) } });
      return (await postToken({ token, body: { owner: OWNER, repo: REPO, ...extra } })).json() as Promise<Record<string, unknown>>;
    };
    /**
     * A PR whose review of `SHA_1` was dispatched as run 9000. The registry holds `takesOver`, which an earlier `/token`
     * request of the test may have changed. `set` changes the fake GitHub before the dispatch.
     */
    const dispatched = async (takesOver = true, set: Partial<ReturnType<typeof fakeGitHub>> = {}) => {
      await setTakesOverCheck(REPOSITORY_ID, takesOver);
      const pr = pullRequest();
      const github = Object.assign(fakeGitHub(pr.number), set);
      await pr.send('pull_request', pr.push(SHA_1), 'd-push');
      await runDurableObjectAlarm(pr.stub);
      const end = async (conclusion = 'success', run = 9000) => {
        await pr.stub.runCompleted(key(crypto.randomUUID()), run, conclusion);
        await runDurableObjectAlarm(pr.stub);
      };
      /** Pushes `sha` as the PR's new head and starts its review. */
      const push = async (sha: string) => {
        github.head = sha;
        await pr.send('pull_request', pr.push(sha), `d-push-${sha.slice(0, 1)}`);
        await runDurableObjectAlarm(pr.stub);
      };
      return { pr, github, ask, end, push };
    };

    /** The tokens minted for check runs. */
    const checkMints = (github: ReturnType<typeof fakeGitHub>) => github.mints.filter((mint) => 'checks' in mint.permissions);

    it('shows a queued `Manki` check before the dispatch, and hands it to a run that takes it over', async () => {
      const pr = pullRequest();
      const github = fakeGitHub(pr.number);
      // The check is there although GitHub has not taken the dispatch yet.
      github.dispatchStatuses = [502];
      await pr.send('pull_request', pr.push(SHA_1), 'd-push');
      await runDurableObjectAlarm(pr.stub);
      expect(await workRows(pr.stub)).toMatchObject([{ status: 'dispatching', check_id: 500, check_head: SHA_1 }]);
      expect(github.waitingChecks).toEqual([WAITING]);
      expect(github.checkRuns).toEqual([]);

      // The retry dispatches the run and keeps the one check.
      advanceClock(DISPATCH_BACKOFF_MS[0]);
      await runDurableObjectAlarm(pr.stub);
      expect(await workRows(pr.stub)).toMatchObject([{ status: 'running', run_id: 9000, check_id: 500 }]);
      expect(github.waitingChecks).toHaveLength(1);

      const workflow_ref = `${OWNER}/${REPO}/.github/workflows/manki-dispatch.yml@refs/heads/main`;
      const token = await oidcToken({ claims: { repository_id: String(REPOSITORY_ID), workflow_ref } });
      const reply = await (await postToken({ token, body: { owner: OWNER, repo: REPO, takes_over_check: true } })).json();
      expect(reply).toMatchObject({ token: 'ghs_repo', check_run: { id: 500, head_sha: SHA_1 } });
      expect(github.waitingChecks).toEqual([WAITING]);

      // The run completes the check it took over, so the Worker leaves it alone and forgets it.
      Object.assign(github.waitingChecks[0], { status: 'completed', conclusion: 'success', output: { title: 'Approved', summary: 'Looks good' } });
      await pr.stub.runCompleted(key('d-end'), 9000, 'success');
      await runDurableObjectAlarm(pr.stub);
      expect(github.waitingChecks).toMatchObject([{ conclusion: 'success', output: { title: 'Approved' } }]);
      expect(await workRows(pr.stub)).toMatchObject([{ status: 'done', check_id: null, check_head: null }]);
    });

    it('shows the waiting check of a push review queued behind a run, lets no reply go first and hands the check to its run', async () => {
      const { pr, github, ask, end } = await dispatched();
      // A review state check queued first does not let a reply past the review behind it.
      await pr.send('pull_request_review', pr.review());
      github.head = SHA_2;
      await pr.send('pull_request', pr.push(SHA_2), 'd-push-2');
      await runDurableObjectAlarm(pr.stub);
      const queued = {
        id: 501, head_sha: SHA_2, status: 'queued', external_id: 'd-push-2',
        output: { title: 'Queued', summary: 'Manki reviews `2222222` once the Manki runs before it on this pull request end and GitHub Actions gives its run a runner.' },
      };
      expect(github.waitingChecks).toEqual([WAITING, queued]);
      await pr.send('pull_request_review_comment', pr.reply('Fixed'));
      await end();
      await end('success', 9001);
      expect(github.dispatches.map(({ inputs }) => inputs.event)).toEqual(['pull_request', 'pull_request_review', 'pull_request']);
      expect(github.waitingChecks).toMatchObject([{ status: 'completed', output: { title: 'Superseded by a newer commit' } }, queued]);
      expect(await ask({ takes_over_check: true }, 9002)).toMatchObject({ check_run: { id: 501, head_sha: SHA_2 } });

      // A pause holds the push review back, so it shows no check.
      const paused = await dispatched();
      await paused.pr.stub.report(9000, { pause: { reason: 'Round cap reached.' } });
      await paused.pr.send('pull_request', paused.pr.push(SHA_2), 'd-push-2');
      await runDurableObjectAlarm(paused.pr.stub);
      expect(paused.github.waitingChecks).toEqual([WAITING]);
    });

    it('ends the waiting check before the token leaves for a run that reports in a check of its own', async () => {
      const { pr, github, ask, end } = await dispatched();
      // The token mint that follows the hand-over finds the check ended already.
      const atMint: string[] = [];
      const mints = github.mints.length;
      const fetched = vi.mocked(globalThis.fetch).getMockImplementation()!;
      vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
        if (new Request(input, init).url.endsWith('/access_tokens') && github.mints.length > mints) atMint.push(github.waitingChecks[0].status);
        return fetched(input, init);
      });

      expect(await ask()).not.toHaveProperty('check_run');
      expect(atMint.at(-1)).toBe('completed');
      const ended = {
        ...WAITING, status: 'completed', conclusion: 'cancelled',
        output: { title: 'Review run started', summary: 'The review reports in a `Manki` check of its own.' },
      };
      expect(github.waitingChecks).toEqual([ended]);
      expect(await workRows(pr.stub)).toMatchObject([{ status: 'running', check_id: null }]);

      // Neither a later token request nor the run's end touches the check again.
      expect(await ask({ takes_over_check: true })).not.toHaveProperty('check_run');
      await end();
      expect(github.waitingChecks).toEqual([ended]);

      // GitHub reads the check created last. Another `Manki` check on the head since, such as that of a second PR with
      // the same head commit, would be read ahead of the waiting check, so the run reports in a check of its own.
      const joined = await dispatched();
      joined.github.reviewedHeads = [SHA_1];
      expect(await joined.ask({ takes_over_check: true })).not.toHaveProperty('check_run');
      expect(joined.github.waitingChecks).toEqual([ended]);
      // So does a run whose head's checks cannot be listed.
      const unlisted = await dispatched();
      unlisted.github.checkListStatus = 502;
      expect(await unlisted.ask({ takes_over_check: true })).not.toHaveProperty('check_run');
      expect(unlisted.github.waitingChecks).toEqual([ended]);
      // A check the run already set in progress stays with it.
      const taken = await dispatched();
      expect(await taken.ask({ takes_over_check: true })).toMatchObject({ check_run: { id: 500, head_sha: SHA_1 } });
      taken.github.waitingChecks[0].status = 'in_progress';
      taken.github.reviewedHeads = [SHA_1];
      expect(await taken.ask({ takes_over_check: true })).toMatchObject({ check_run: { id: 500, head_sha: SHA_1 } });
      expect(taken.github.waitingChecks).toEqual([{ ...WAITING, status: 'in_progress' }]);

      // While GitHub fails to end the check, the run gets no token, so it cannot create its own check first.
      const failing = await dispatched();
      failing.github.waitingCheckStatuses = [502];
      expect(await failing.ask()).toMatchObject({ error: 'Token generation failed' });
      expect(failing.github.waitingChecks).toEqual([WAITING]);
      expect(await failing.ask()).toMatchObject({ token: 'ghs_repo' });
      expect(failing.github.waitingChecks).toMatchObject([{ status: 'completed', output: { title: 'Review run started' } }]);

      // A run that ended without its token has no check of its own, and its waiting check says so.
      const ended502 = await dispatched();
      ended502.github.waitingCheckStatuses = [502];
      await ended502.ask();
      await ended502.end('failure');
      expect(ended502.github.waitingChecks).toMatchObject([{ status: 'completed', conclusion: 'failure', output: { title: 'Review did not run' } }]);
    });

    type Dispatched = Awaited<ReturnType<typeof dispatched>>;
    const DID_NOT_RUN = "The review run ended without reviewing `1111111`. "
      + "Tick **Review now** or **Review again**, whichever Manki's settings comment shows, to review it.";

    // Each case is a way a run ends before Manki takes its check over. Its `/token` requests say `takes_over_check`.
    it.each<[string, (run: Dispatched) => unknown, string, Record<string, string>, Partial<ReturnType<typeof fakeGitHub>>?]>([
      ['a run that asked for no token and ended, as one that found the head moved before it', () => {}, 'success', {
        conclusion: 'cancelled', title: 'Review did not run', summary: DID_NOT_RUN,
      }],
      ['a run that failed before it asked for a token, as one without a provider credential', () => {}, 'failure', {
        conclusion: 'failure', title: 'Review did not run', summary: DID_NOT_RUN,
      }],
      ['a run that got its token and ended without a review, as with `auto_review` off', ({ ask }) => ask({ takes_over_check: true }), 'success', {
        conclusion: 'cancelled', title: 'Review did not run', summary: DID_NOT_RUN,
      }],
      ['a run that got its token and failed, and whose post step asked for a token again', async ({ ask }) => {
        await ask({ takes_over_check: true });
        await ask({ takes_over_check: true });
      }, 'failure', { conclusion: 'failure', title: 'Review did not run', summary: DID_NOT_RUN }],
      ['a run whose head a newer commit replaced', async ({ github, ask }) => {
        await ask({ takes_over_check: true });
        github.head = SHA_2;
      }, 'success', {
        conclusion: 'cancelled', title: 'Superseded by a newer commit',
        summary: '`1111111` is no longer the head of this pull request, so it was not reviewed. Manki reviews the new head.',
      }],
      ['a run on a private repository whose head a newer commit replaced', ({ github }) => { github.head = SHA_2; }, 'success', {
        conclusion: 'cancelled', title: 'Superseded by a newer commit',
        summary: '`1111111` is no longer the head of this pull request, so it was not reviewed. Manki reviews the new head.',
      }, { privateRepository: true }],
      ['a run that took the check over and was cancelled', async ({ github, ask }) => {
        await ask({ takes_over_check: true });
        github.waitingChecks[0].status = 'in_progress';
      }, 'cancelled', { conclusion: 'cancelled', title: 'Review stopped', summary: 'The run ended before the review finished.' }],
      ['a run that took the check over and failed', async ({ github, ask }) => {
        await ask({ takes_over_check: true });
        github.waitingChecks[0].status = 'in_progress';
      }, 'failure', { conclusion: 'failure', title: 'Review stopped', summary: 'The run ended before the review finished.' }],
    ])('ends the waiting check of %s', async (_case, before, conclusion, { conclusion: ended, ...output }, set) => {
      const run = await dispatched(true, set);
      const { pr, github, end } = run;
      await before(run);
      // Naming the check in a token reply hands nothing over: the check stays the Worker's to end until the run completes it.
      expect(await workRows(pr.stub)).toMatchObject([{ status: 'running', check_id: 500, check_own: 0 }]);
      await end(conclusion);
      expect(github.waitingChecks).toEqual([{ ...WAITING, status: 'completed', conclusion: ended, output }]);
      expect(await workRows(pr.stub)).toMatchObject([{ status: 'done', check_id: null }]);
      // A waiting check never ends as a pass.
      expect(['success', 'neutral', 'skipped']).not.toContain(github.waitingChecks[0].conclusion);
    });

    it('ends the waiting check of a run the poll cancelled past its timeout before Manki took the check over', async () => {
      const { pr, github } = await dispatched();
      github.runs.set(9000, { status: 'in_progress', run_started_at: new Date().toISOString() });
      advanceClock(RUNNING_RUN_TIMEOUT_MS + 1);
      await runDurableObjectAlarm(pr.stub);
      expect(github.cancels).toEqual([9000]);
      expect(github.waitingChecks).toMatchObject([{
        status: 'completed', conclusion: 'timed_out',
        output: { title: 'Review timed out', summary: 'Manki stopped the review run of `1111111`: run went past its timeout, cancel requested.' },
      }]);
      expect(await workRows(pr.stub)).toMatchObject([{ status: 'timed_out', check_id: null }]);
    });

    it('ends the waiting check of a review that never got a run: a refused dispatch, no runner, a closed PR', async () => {
      const refused = pullRequest();
      const refusedGitHub = fakeGitHub(refused.number);
      refusedGitHub.dispatchStatuses = [422];
      await refused.send('pull_request', refused.push(SHA_1));
      await runDurableObjectAlarm(refused.stub);
      expect(refusedGitHub.waitingChecks).toMatchObject([{
        status: 'completed', conclusion: 'failure',
        output: { title: 'Review could not start', summary: 'Manki could not start the review run of `1111111`: dispatch refused with 422: {"message":"no"}.' },
      }]);

      // The check waits on through the second dispatch of a run no runner picked up, and times out with it.
      const stuck = pullRequest();
      const stuckGitHub = fakeGitHub(stuck.number);
      await stuck.send('pull_request', stuck.push(SHA_1), 'd-push');
      await runDurableObjectAlarm(stuck.stub);
      // A reply's approval would create a newer check on the head, so the reply waits while the review holds its check.
      await stuck.send('pull_request_review_comment', stuck.reply('Fixed'));
      advanceClock(QUEUED_RUN_TIMEOUT_MS + 1);
      await runDurableObjectAlarm(stuck.stub);
      expect(await workRows(stuck.stub)).toMatchObject([{ status: 'running', run_id: 9001, requeues: 1, check_id: 500 }, { kind: 'thread', status: 'queued' }]);
      expect(stuckGitHub.waitingChecks).toEqual([WAITING]);
      advanceClock(QUEUED_RUN_TIMEOUT_MS + 1);
      await runDurableObjectAlarm(stuck.stub);
      expect(stuckGitHub.waitingChecks).toMatchObject([{
        status: 'completed', conclusion: 'timed_out',
        output: { title: 'Review timed out', summary: 'Manki stopped the review run of `1111111`: run never started, cancel requested.' },
      }]);

      // A close drops a review still waiting for its dispatch to go through.
      const closed = pullRequest();
      const closedGitHub = fakeGitHub(closed.number);
      closedGitHub.dispatchStatuses = [502];
      await closed.send('pull_request', closed.push(SHA_1));
      await runDurableObjectAlarm(closed.stub);
      await closed.send('pull_request', closed.close(false));
      await runDurableObjectAlarm(closed.stub);
      expect(closedGitHub.waitingChecks).toMatchObject([{
        status: 'completed', conclusion: 'cancelled',
        output: { title: 'Review not started', summary: 'Manki did not start the review of `1111111`: pull request closed.' },
      }]);
    });

    it('creates none on a head that has a `Manki` check, without checks: write or when GitHub fails, and still dispatches', async () => {
      // The check of an earlier review of the head, completed or still open, would be read behind a new one. So a run
      // that finds its commit reviewed already never meets a waiting check.
      for (const earlier of ['completed', 'open']) {
        const reviewed = pullRequest();
        const reviewedGitHub = fakeGitHub(reviewed.number);
        if (earlier === 'completed') reviewedGitHub.reviewedHeads = [SHA_1];
        else reviewedGitHub.openChecks = [{ id: 70, head_sha: SHA_1 }];
        await reviewed.send('issue_comment', reviewed.comment('@manki review'));
        await runDurableObjectAlarm(reviewed.stub);
        expect(reviewedGitHub.waitingChecks).toEqual([]);
        expect(reviewedGitHub.dispatches).toHaveLength(1);
        expect(await workRows(reviewed.stub)).toMatchObject([{ status: 'running', check_id: null }]);
      }
      // Another app's check of the same name does not count.
      const other = pullRequest();
      const otherGitHub = fakeGitHub(other.number);
      otherGitHub.openChecks = [{ id: 69, head_sha: SHA_1, app_id: 15368 }];
      await other.send('pull_request', other.push(SHA_1));
      await runDurableObjectAlarm(other.stub);
      expect(otherGitHub.waitingChecks).toHaveLength(1);

      const denied = pullRequest();
      const deniedGitHub = fakeGitHub(denied.number);
      deniedGitHub.mintFailures = [{ permission: 'checks', reply: 422 }];
      await denied.send('pull_request', denied.push(SHA_1));
      await runDurableObjectAlarm(denied.stub);
      expect(deniedGitHub.waitingChecks).toEqual([]);
      expect(await workRows(denied.stub)).toMatchObject([{ status: 'running', check_id: null }]);

      const failing = pullRequest();
      const failingGitHub = fakeGitHub(failing.number);
      failingGitHub.checkRunStatus = 502;
      await failing.send('pull_request', failing.push(SHA_1));
      await runDurableObjectAlarm(failing.stub);
      expect(await workRows(failing.stub)).toMatchObject([{ status: 'running', check_id: null }]);
      expect(logged(log, 'coordinator_waiting_check_failed')).toMatchObject([{ pr: failing.number, error: 'creating the waiting check failed with 502' }]);
    });

    it('reuses the waiting check of a review dispatched again, for its skip report or on its new head', async () => {
      const again = async () => {
        const pr = pullRequest();
        const github = fakeGitHub(pr.number);
        await pr.send('pull_request', pr.push(SHA_1));
        await runDurableObjectAlarm(pr.stub);
        advanceClock(QUEUED_RUN_TIMEOUT_MS + 1);
        return { pr, github };
      };
      // The run never started, and the PR matches a skip rule by the second dispatch: the one check becomes the skip report.
      const skipped = await again();
      Object.assign(skipped.github, { config: 'skip_labels: [no-review]', labels: ['no-review'] });
      await runDurableObjectAlarm(skipped.pr.stub);
      await runDurableObjectAlarm(skipped.pr.stub);
      expect(skipped.github.checkRuns).toEqual([]);
      expect(skipped.github.waitingChecks).toMatchObject([{ id: 500, status: 'completed', conclusion: 'skipped', output: { title: 'Review skipped' } }]);
      expect(await workRows(skipped.pr.stub)).toMatchObject([{ status: 'skipped', check_id: null }]);

      // GitHub reads the check created last. Past another `Manki` check on the head, the report is a new check and the waiting one ends.
      const joined = await again();
      Object.assign(joined.github, { config: 'skip_labels: [no-review]', labels: ['no-review'], reviewedHeads: [SHA_1] });
      await runDurableObjectAlarm(joined.pr.stub);
      await runDurableObjectAlarm(joined.pr.stub);
      expect(joined.github.checkRuns).toMatchObject([{ head_sha: SHA_1, conclusion: 'skipped', output: { title: 'Review skipped' } }]);
      expect(joined.github.waitingChecks).toMatchObject([{ id: 500, status: 'completed', conclusion: 'cancelled', output: { title: 'Review not started' } }]);
      expect(await workRows(joined.pr.stub)).toMatchObject([{ status: 'skipped', check_id: null }]);

      // A waiting check GitHub refuses to change is forgotten, and the report is a new check.
      const refused = await again();
      Object.assign(refused.github, { config: 'skip_labels: [no-review]', labels: ['no-review'], waitingCheckStatuses: [403] });
      await runDurableObjectAlarm(refused.pr.stub);
      await runDurableObjectAlarm(refused.pr.stub);
      expect(refused.github.checkRuns).toMatchObject([{ head_sha: SHA_1, conclusion: 'skipped', output: { title: 'Review skipped' } }]);
      expect(refused.github.waitingChecks).toMatchObject([{ id: 500, status: 'queued' }]);
      expect(await workRows(refused.pr.stub)).toMatchObject([{ status: 'skipped', check_id: null }]);
      expect(logged(log, 'coordinator_waiting_check_refused')).toMatchObject([{ pr: refused.pr.number, check_id: 500, status: 403 }]);

      // The head moved by the second dispatch: the old head's check ends, and the new head gets its own.
      const moved = await again();
      moved.github.head = SHA_2;
      await runDurableObjectAlarm(moved.pr.stub);
      await runDurableObjectAlarm(moved.pr.stub);
      expect(moved.github.waitingChecks).toMatchObject([
        { id: 500, head_sha: SHA_1, status: 'completed', conclusion: 'cancelled', output: { title: 'Superseded by a newer commit' } },
        { id: 501, head_sha: SHA_2, status: 'queued', output: { title: 'Waiting for a runner' } },
      ]);
      expect(await workRows(moved.pr.stub)).toMatchObject([{ status: 'running', check_id: 501, check_head: SHA_2 }]);
    });

    it('drops the queued push review of the head a late run reviewed instead, and keeps a requested one', async () => {
      const { pr, github, end } = await dispatched();
      // A push lands while the run waits for a runner, so the run reviews that head once it starts.
      github.head = SHA_2;
      await pr.send('pull_request', pr.push(SHA_2), 'd-push-2');
      await runDurableObjectAlarm(pr.stub);
      expect(await pr.stub.report(9000, { reviewed: { commit: SHA_2 } })).toEqual({ accepted: true, changed: ['reviewed'] });
      expect(await workRows(pr.stub)).toMatchObject([{ status: 'running' }, { head_sha: SHA_2, status: 'dropped', note: 'an earlier run reviewed it' }]);
      expect(await pr.stub.catchUpState(SHA_2)).toBe('handled');
      expect(await pr.send('pull_request', pr.push(SHA_2))).toEqual({ accepted: true, effect: 'head already reviewed or under review' });
      await end();
      expect(github.dispatches).toHaveLength(1);
      expect(github.waitingChecks).toMatchObject([
        { head_sha: SHA_1, conclusion: 'cancelled', output: { title: 'Superseded by a newer commit' } },
        { head_sha: SHA_2, conclusion: 'cancelled', output: { title: 'Review not started', summary: `Manki did not start the review of \`${SHA_2.slice(0, 7)}\`: an earlier run reviewed it.` } },
      ]);

      // A review someone asked for still runs on that head.
      const asked = await dispatched();
      asked.github.head = SHA_2;
      await asked.pr.send('issue_comment', asked.pr.comment('@manki review'), 'd-request');
      await asked.pr.send('pull_request', asked.pr.push(SHA_2), 'd-push-2');
      await runDurableObjectAlarm(asked.pr.stub);
      await asked.pr.stub.report(9000, { reviewed: { commit: SHA_2 } });
      await asked.end();
      expect(asked.github.dispatches.map(({ inputs }) => inputs.event)).toEqual(['pull_request', 'issue_comment']);

      // So does the review of a PR marked ready, whose run decides the approval of the reviewed head.
      const ready = await dispatched();
      ready.github.head = SHA_2;
      await ready.pr.send('pull_request', ready.pr.push(SHA_2, 'ready_for_review'), 'd-ready');
      await ready.pr.stub.report(9000, { reviewed: { commit: SHA_2 } });
      await ready.end();
      expect(ready.github.dispatches.map(({ inputs }) => `${inputs.event}.${inputs.action}`)).toEqual(['pull_request.synchronize', 'pull_request.ready_for_review']);
    });

    it('creates a waiting check only once a run of the repository said it takes one over, and none once a run does not', async () => {
      // Moving up: the first review gets none. Its run says it takes one over, so the next review gets one.
      log.mockClear();
      const up = await dispatched(false);
      expect(up.github.waitingChecks).toEqual([]);
      // With no check to create or end, no token for checks is minted.
      expect(checkMints(up.github)).toEqual([]);
      expect(await workRows(up.pr.stub)).toMatchObject([{ status: 'running', check_ref: null }]);
      expect(await up.ask({ takes_over_check: true })).not.toHaveProperty('check_run');
      await up.end();
      await up.push(SHA_2);
      expect(up.github.waitingChecks).toMatchObject([{ id: 500, head_sha: SHA_2, status: 'queued', external_id: 'd-push-2' }]);
      expect(await up.ask({ takes_over_check: true }, 9001)).toMatchObject({ check_run: { id: 500, head_sha: SHA_2 } });

      // Moving down: the run that does not take its check over has it cancelled, and the next review gets none.
      const down = await dispatched();
      expect(await down.ask()).not.toHaveProperty('check_run');
      await down.end();
      await down.push(SHA_2);
      expect(down.github.waitingChecks).toEqual([{
        ...WAITING, status: 'completed', conclusion: 'cancelled',
        output: { title: 'Review run started', summary: 'The review reports in a `Manki` check of its own.' },
      }]);
      expect(down.github.dispatches).toHaveLength(2);
      // Neither does another pull request of the repository.
      const other = pullRequest();
      const otherGitHub = fakeGitHub(other.number);
      await other.send('pull_request', other.push(SHA_1));
      await runDurableObjectAlarm(other.stub);
      expect(otherGitHub.waitingChecks).toEqual([]);
      expect(otherGitHub.dispatches).toHaveLength(1);
      expect(logged(log, 'reconciler_check_ability').map((line) => line.takes_over_check)).toEqual([false, true, false]);

      // Only a `/token` request changes the answer. A run that ends without asking keeps it, whatever its conclusion, and
      // so does a review that never got a run. The next review still gets its waiting check.
      log.mockClear();
      for (const conclusion of ['success', 'failure', 'cancelled']) {
        const silent = await dispatched();
        await silent.end(conclusion);
        await silent.push(SHA_2);
        expect(silent.github.waitingChecks).toMatchObject([{ output: { title: 'Review did not run' } }, { head_sha: SHA_2, status: 'queued' }]);
      }
      const refused = await dispatched(true, { dispatchStatuses: [422] });
      await refused.push(SHA_2);
      expect(refused.github.waitingChecks).toMatchObject([{ output: { title: 'Review could not start' } }, { head_sha: SHA_2, status: 'queued' }]);
      expect(logged(log, 'reconciler_check_ability').map((line) => line.takes_over_check)).not.toContain(false);

      // An opt-out clears the answer: the dispatch workflow leaves the default branch, the coordinator reads that, and
      // the registry forgets the repository. Opted in again, the repository gets no waiting check.
      const moved = await dispatched();
      await moved.end();
      moved.github.workflows = {};
      advanceClock(OPT_IN_TTL_MS + 1);
      await moved.push(SHA_2);
      expect(moved.github.dispatches).toHaveLength(1);
      moved.github.workflows = { 'manki-dispatch.yml': DISPATCH_WORKFLOW_YAML };
      advanceClock(OPT_IN_TTL_MS + 1);
      await moved.push(SHA_3);
      expect(moved.github.dispatches).toHaveLength(2);
      expect(moved.github.waitingChecks).toMatchObject([{ head_sha: SHA_1, output: { title: 'Review did not run' } }]);
    });

    it('creates no waiting check while the registry cannot be read, and believes a run only once the registry stored it', async () => {
      const registry = RUNTIME_ENV.RECONCILER;
      const down = async () => {
        throw new Error('registry down');
      };
      const pr = pullRequest();
      const github = fakeGitHub(pr.number);
      const review = async (sha: string, run: number) => {
        github.head = sha;
        await pr.send('pull_request', pr.push(sha));
        await runDurableObjectAlarm(pr.stub);
        await ask({ takes_over_check: true }, run);
        await pr.stub.runCompleted(key(crypto.randomUUID()), run, 'success');
      };
      RUNTIME_ENV.RECONCILER = { getByName: () => ({ recordOptIn: down, recordCheckAbility: down }) } as unknown as typeof registry;
      try {
        await review(SHA_1, 9000);
        expect(logged(log, 'coordinator_record_opt_in_error')).toHaveLength(1);
        expect(logged(log, 'coordinator_record_check_ability_error')).toHaveLength(1);
      } finally {
        RUNTIME_ENV.RECONCILER = registry;
      }
      // The run of the first review could not store its answer, so the second review gets none either. Its run stores it.
      await review(SHA_2, 9001);
      expect(github.waitingChecks).toEqual([]);
      await review(SHA_3, 9002);
      expect(github.waitingChecks).toMatchObject([{ head_sha: SHA_3 }]);
      expect(github.dispatches).toHaveLength(3);
    });

    it('creates none with the switch off or for a push the base config does not review, and still ends an open one', async () => {
      const { pr, github, end, push } = await dispatched();
      setWaitingCheckEnabled(false);
      await end();
      expect(github.waitingChecks).toMatchObject([{ status: 'completed', conclusion: 'cancelled', output: { title: 'Review did not run' } }]);
      await push(SHA_2);
      expect(github.waitingChecks).toHaveLength(1);
      expect(await workRows(pr.stub)).toMatchObject([{ status: 'done' }, { status: 'running', check_ref: null }]);
      const fresh = await dispatched();
      expect(fresh.github.waitingChecks).toEqual([]);
      expect(checkMints(fresh.github)).toEqual([]);
      setWaitingCheckEnabled(true);

      // With `auto_review` off the run of a push reviews nothing. A value that is not `true` and a config that does not parse count as off.
      for (const config of ['auto_review: false', 'auto_review: sometimes', 'auto_review: [true']) {
        const off = await dispatched(true, { config });
        expect(off.github.waitingChecks).toEqual([]);
        expect(checkMints(off.github)).toEqual([]);
        expect(off.github.dispatches).toHaveLength(1);
      }
      expect((await dispatched(true, { config: 'auto_review: true' })).github.waitingChecks).toEqual([WAITING]);
      // A push queued behind a run shows its check before the config is read, and the review's start ends it.
      const queued = await dispatched(true, { config: 'auto_review: true' });
      await queued.pr.send('pull_request', queued.pr.push(SHA_2), 'd-push-2');
      await runDurableObjectAlarm(queued.pr.stub);
      Object.assign(queued.github, { config: 'auto_review: false', head: SHA_2 });
      await queued.end();
      expect(queued.github.waitingChecks.at(-1)).toMatchObject({
        head_sha: SHA_2, status: 'completed', conclusion: 'cancelled',
        output: { title: 'Automatic review off', summary: expect.stringMatching(/^The base branch's `\.manki\.yml` turns automatic review off, so Manki does not review `2222222` for this push\./) },
      });
      expect(await workRows(queued.pr.stub)).toMatchObject([{ status: 'done' }, { status: 'running', check_ref: null }]);
      // A base branch without the file takes the default branch's, and the check names that file.
      const fromDefault = await dispatched(true, { config: 'auto_review: true', baseRef: 'develop' });
      await fromDefault.pr.send('pull_request', fromDefault.pr.push(SHA_2), 'd-push-2');
      await runDurableObjectAlarm(fromDefault.pr.stub);
      Object.assign(fromDefault.github, { config: null, configAt: { main: 'auto_review: false' }, head: SHA_2 });
      await fromDefault.end();
      expect(fromDefault.github.configReads).toEqual(['develop', 'develop', 'main']);
      expect(fromDefault.github.waitingChecks.at(-1)).toMatchObject({
        head_sha: SHA_2, status: 'completed', conclusion: 'cancelled',
        output: { title: 'Automatic review off', summary: expect.stringMatching(/^The default branch's `\.manki\.yml`, which applies because the base branch has none, turns automatic review off, so Manki does not review `2222222` for this push\./) },
      });
      // A config that cannot be read says nothing about `auto_review`, so the run gets the check.
      const unread = await dispatched(true, { config: 'auto_review: true' });
      await unread.pr.send('pull_request', unread.pr.push(SHA_2), 'd-push-2');
      await runDurableObjectAlarm(unread.pr.stub);
      Object.assign(unread.github, { configStatus: 200, config: 'x'.repeat(64 * 1024 + 1), head: SHA_2 });
      await unread.end();
      expect(unread.github.waitingChecks.at(-1)).toMatchObject({ head_sha: SHA_2, status: 'queued' });
      expect(await unread.ask({ takes_over_check: true }, 9001)).toMatchObject({ check_run: { head_sha: SHA_2 } });
      // A review someone asked for runs whatever `auto_review` says.
      const asked = pullRequest();
      const askedGitHub = Object.assign(fakeGitHub(asked.number), { config: 'auto_review: false' });
      await asked.send('issue_comment', asked.comment('@manki review'));
      await runDurableObjectAlarm(asked.stub);
      expect(askedGitHub.waitingChecks).toMatchObject([{ head_sha: SHA_1, status: 'queued' }]);
    });

    it('finds a waiting check whose create reply was lost by its `external_id` and ends it, never handing it over', async () => {
      const ended = (conclusion: string, title: string) => [{ ...WAITING, status: 'completed', conclusion, output: { title, summary: expect.any(String) } }];
      // GitHub created the check and its reply was lost, so the run is not told about it and the check ends before the token leaves.
      const lost = await dispatched(true, { checkRunReplyLost: true });
      expect(lost.github.waitingChecks).toEqual([WAITING]);
      expect(await workRows(lost.pr.stub)).toMatchObject([{ status: 'running', check_id: null, check_head: SHA_1, check_ref: 'd-push' }]);
      expect(await lost.ask({ takes_over_check: true })).not.toHaveProperty('check_run');
      expect(lost.github.waitingChecks).toEqual(ended('cancelled', 'Review run started'));
      expect(await workRows(lost.pr.stub)).toMatchObject([{ status: 'running', check_head: null, check_ref: null }]);
      expect(logged(log, 'coordinator_waiting_check_found')).toMatchObject([{ pr: lost.pr.number, check_id: 500 }]);

      // A run that never asks for a token leaves the check to the end of its review.
      const silent = await dispatched(true, { checkRunReplyLost: true });
      await silent.end('failure');
      expect(silent.github.waitingChecks).toEqual(ended('failure', 'Review did not run'));
      expect(await workRows(silent.pr.stub)).toMatchObject([{ status: 'done', check_ref: null }]);

      // A second dispatch of the review, on a newer head, creates no other check while the first is still to find.
      const again = await dispatched(true, { checkRunReplyLost: true });
      again.github.head = SHA_2;
      advanceClock(QUEUED_RUN_TIMEOUT_MS + 1);
      await runDurableObjectAlarm(again.pr.stub);
      expect(await workRows(again.pr.stub)).toMatchObject([{ status: 'running', run_id: 9001, check_id: null, check_head: SHA_1, check_ref: 'd-push' }]);
      expect(again.github.waitingChecks).toEqual([WAITING]);

      // When GitHub created nothing, the review is looked at until it ends, since GitHub may list a check late.
      const none = await dispatched(true, { checkRunStatus: 502 });
      expect(await none.ask({ takes_over_check: true })).toMatchObject({ token: 'ghs_repo' });
      expect(await workRows(none.pr.stub)).toMatchObject([{ status: 'running', check_id: null, check_ref: 'd-push' }]);
      await none.end();
      expect(await workRows(none.pr.stub)).toMatchObject([{ status: 'done', check_head: null, check_ref: null }]);
      expect(none.github.waitingChecks).toEqual([]);

      // A create GitHub refuses made nothing, so nothing is looked for.
      const refused = await dispatched(true, { checkRunStatus: 403 });
      expect(await workRows(refused.pr.stub)).toMatchObject([{ status: 'running', check_head: null, check_ref: null }]);
    });

    it('tries a waiting check GitHub fails to end again and starts no review meanwhile, and forgets one GitHub refuses to show', async () => {
      const { pr, github, end } = await dispatched();
      await pr.send('issue_comment', pr.comment('@manki review'));
      // An alarm pass ends waiting checks before it starts a review and once more at its end, so both tries fail.
      github.waitingCheckStatuses = [502, 502];
      await end();
      expect(github.waitingChecks).toEqual([WAITING]);
      // The next run could create its own check before this one ends, so it waits.
      expect(await workRows(pr.stub)).toMatchObject([{ status: 'done', check_id: 500 }, { status: 'queued' }]);
      expect(github.dispatches).toHaveLength(1);
      expect(await runInDurableObject(pr.stub, (_instance, state) => state.storage.getAlarm())).toBe(Date.now() + POLL_MS);
      advanceClock(POLL_MS);
      await runDurableObjectAlarm(pr.stub);
      expect(github.waitingChecks).toMatchObject([{ status: 'completed', conclusion: 'cancelled', output: { title: 'Review did not run' } }]);
      expect(await workRows(pr.stub)).toMatchObject([{ check_id: null }, { status: 'running', check_id: null }]);
      expect(github.dispatches).toHaveLength(2);

      // A thread reply goes ahead of a review state check, and waits for the check to end like any item of the lane.
      const held = await dispatched();
      await held.pr.send('pull_request_review', held.pr.review());
      await held.pr.send('pull_request_review_comment', held.pr.reply('Fixed'));
      held.github.waitingCheckStatuses = [502, 502];
      await held.end();
      const kinds = async () => (await workRows(held.pr.stub)).map((row) => `${row.kind}:${row.status}:${row.check_id}`);
      expect(await kinds()).toEqual(['review:done:500', 'review_state:queued:null', 'thread:queued:null']);
      expect(held.github.dispatches).toHaveLength(1);
      advanceClock(POLL_MS);
      await runDurableObjectAlarm(held.pr.stub);
      expect(held.github.waitingChecks).toMatchObject([{ status: 'completed', conclusion: 'cancelled' }]);
      expect(await kinds()).toEqual(['review:done:null', 'review_state:queued:null', 'thread:running:null']);
      expect(held.github.dispatches).toHaveLength(2);

      const gone = await dispatched();
      gone.github.waitingCheckStatuses = [404];
      await gone.end();
      expect(gone.github.waitingChecks).toEqual([WAITING]);
      expect(await workRows(gone.pr.stub)).toMatchObject([{ status: 'done', check_id: null }]);
      expect(logged(log, 'coordinator_waiting_check_refused')).toMatchObject([{ pr: gone.pr.number, check_id: 500, status: 404 }]);
    });
  });

  describe('settings boxes', () => {
    const SETTINGS = 1500;
    const boxes = (ticked: string[] = []) => ['Last reviewed `1111111` · head `1111111` · up to date', '',
      ...(['pause', 'again', 'deeper', 'cancel', 'draft', 'auto'] as const).map((box) => `- [${ticked.includes(box) ? 'x' : ' '}] ${box} <!-- manki-box:${box} -->`),
      '<!-- manki-settings -->', '<!-- manki-bot -->'].join('\n');
    /** A running review's progress comment as Manki writes it, with a hidden marker another writer appended. */
    const LABELS = { pause: 'Pause automatic reviews', deeper: 'Deeper review', cancel: 'Cancel this review', draft: 'Review this draft' };
    const boxLines = (ticked: string[], shown = Object.keys(LABELS) as Array<keyof typeof LABELS>) =>
      shown.map((box) => `- [${ticked.includes(box) ? 'x' : ' '}] ${LABELS[box]} <!-- manki-box:${box} -->`);
    const progress = (ticked: string[] = [], status = 'review running', head = SHA_1) => ['**Review in progress**', '', '**Planner**', '<!-- manki-bot -->', '', '---',
      `Last reviewed \`1111111\` · head \`${head.slice(0, 7)}\` · ${status}`, ...boxLines(ticked), '<!-- manki-settings -->', '<!-- manki-answered:7 -->'].join('\n');
    /** `progress` once `login` cancelled the review: the progress folded away and the block kept without its Cancel box. */
    const cancelled = (login: string) => [`**Review cancelled by \`@${login}\`.**`, '', '<details><summary>Original progress</summary>', '',
      '**Review in progress**', '', '**Planner**', '<!-- manki-bot -->', '', '</details>', '', '<!-- manki-review-cancelled -->', '', '---',
      'Last reviewed `1111111` · head `1111111` · review cancelled', ...boxLines([], ['pause', 'deeper', 'draft']),
      '<!-- manki-settings -->', '<!-- manki-answered:7 -->'].join('\n');
    const cancelledCheck = (id: number, login: string) => ({
      id, body: { status: 'completed', conclusion: 'cancelled', output: { title: 'Review cancelled', summary: `Review cancelled by \`@${login}\`.` } },
    });
    const setup = () => {
      const pr = pullRequest();
      const github = fakeGitHub(pr.number);
      github.permissions = { alice: 'write' };
      const state = async () => {
        const token = await oidcToken({ claims: { repository_id: String(REPOSITORY_ID), run_id: '9000' } });
        return (await postToken({ path: '/state', token, body: { owner: OWNER, repo: REPO, pr: pr.number } })).json() as Promise<Record<string, unknown>>;
      };
      /** Has `sender` change the boxes from `before` to `after`, and runs the alarm twice, so a review it queues starts. */
      const edit = async (before: string[], after: string[], sender = 'alice', at = new Date().toISOString(), render = boxes) => {
        const payload = issueCommentEvent(render(after), {
          number: pr.number, action: 'edited', author: MANKI_AUTHOR, sender: { login: sender, type: 'User' }, previousBody: render(before),
        });
        github.issueComments.set(SETTINGS, render(after));
        const result = await pr.send('issue_comment', { ...payload, comment: { ...payload.comment!, id: SETTINGS, updated_at: at } });
        await runDurableObjectAlarm(pr.stub);
        await runDurableObjectAlarm(pr.stub);
        return result;
      };
      return { pr, github, state, edit };
    };

    it('pauses automatic reviews until a writer unticks Pause, and keeps reviewing on request meanwhile', async () => {
      const { pr, github, state, edit } = setup();
      await edit([], ['pause']);
      expect(await state()).toMatchObject({ settings: { paused: true } });
      // The status line goes on Manki's newest settings comment, never on someone else's.
      const notice = (status: string) => ['**Review complete**', '<!-- manki-bot -->', '', '---',
        `Last reviewed \`1111111\` · head \`1111111\` · ${status}`, ...boxLines(['pause'], ['pause', 'deeper']), '<!-- manki-settings -->'].join('\n');
      github.issueComments.set(1400, notice('up to date'));
      github.issueComments.set(1600, notice('up to date'));
      github.commentAuthors.set(1600, 'mallory');
      await pr.send('pull_request', pr.push(SHA_1));
      await runDurableObjectAlarm(pr.stub);
      expect(github.dispatches).toEqual([]);
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ status: 'skipped', note: 'pull request is paused' });
      expect(github.checkRuns).toEqual([{
        name: 'Manki', head_sha: SHA_1, status: 'completed', conclusion: 'action_required', details_url: `https://github.com/${OWNER}/${REPO}/pull/${pr.number}`,
        output: {
          title: 'Automatic review paused',
          summary: 'Automatic review is paused by the **Pause automatic reviews** box, so this commit waits. '
            + "Tick **Review now** or **Review again**, whichever Manki's settings comment shows, or untick **Pause automatic reviews** there, to review it.",
        },
      }]);
      expect(github.issueComments.get(1400)).toBe(notice(`automatic review paused, \`${SHA_1.slice(0, 7)}\` waits`));
      expect(github.issueComments.get(1600)).toBe(notice('up to date'));
      // A draft is still dropped and a skip rule still gets its skipped check, so neither is told it waits.
      Object.assign(github, { head: SHA_3, draft: true });
      await pr.send('pull_request', pr.push(SHA_3));
      await runDurableObjectAlarm(pr.stub);
      expect((await workRows(pr.stub)).filter((row) => row.kind === 'review').at(-1)).toMatchObject({ head_sha: SHA_3, status: 'dropped', note: 'pull request is a draft' });
      Object.assign(github, { head: SHA_4, draft: false, config: 'skip_labels: [dependencies]', labels: ['dependencies'] });
      await pr.send('pull_request', pr.push(SHA_4));
      await runDurableObjectAlarm(pr.stub);
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ head_sha: SHA_4, status: 'skipped', conclusion: 'skipped' });
      expect(github.checkRuns.map((check) => [check.head_sha, check.conclusion])).toEqual([[SHA_1, 'action_required'], [SHA_4, 'skipped']]);
      // The skip rule handled the newer push, so unticking Pause has no waiting push to review.
      await edit(['pause'], []);
      await edit([], ['pause']);
      expect(github.dispatches).toEqual([]);
      Object.assign(github, { config: null, labels: [] });
      await edit(['pause'], ['pause', 'again']);
      expect(github.dispatches.at(-1)?.inputs).toMatchObject({ event: 'issue_comment', action: 'edited', comment_id: String(SETTINGS) });
      expect(await state()).toMatchObject({ active: [{ kind: 'review', run_id: 9000, modes: ['again'] }], settings: { paused: true } });
      await pr.stub.runCompleted(key('d-again'), 9000, 'success');

      await edit(['pause'], []);
      expect(await state()).toMatchObject({ settings: { paused: false } });
      github.head = SHA_2;
      await pr.send('pull_request', pr.push(SHA_2));
      await runDurableObjectAlarm(pr.stub);
      expect(github.dispatches.at(-1)?.inputs).toMatchObject({ event: 'pull_request', head_sha: SHA_2 });
      await pr.stub.runCompleted(key('d-push'), 9001, 'success');

      // Unticking Pause reviews the push the pause skipped once, as if it had just arrived. An outsider's review request
      // in between starts no run, so it does not count as a review since. A newest settings comment still in progress
      // is its run's, so the status line is left alone.
      await edit([], ['pause']);
      github.issueComments.set(1700, progress());
      github.head = SHA_3;
      await pr.send('pull_request', pr.push(SHA_3));
      await runDurableObjectAlarm(pr.stub);
      expect(github.issueComments.get(1700)).toBe(progress());
      expect(github.checkRuns.at(-1)).toMatchObject({ head_sha: SHA_3 });
      expect(github.dispatches).toHaveLength(2);
      const outsider = { login: 'mallory', type: 'User' };
      await pr.send('issue_comment', issueCommentEvent('@manki review', { number: pr.number, association: 'NONE', author: outsider, sender: outsider }));
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ kind: 'review', status: 'queued', writer: 0 });
      await edit(['pause'], []);
      expect((await workRows(pr.stub)).find((row) => row.sender === 'mallory')).toMatchObject({ status: 'skipped', note: 'commenter has no write access' });
      expect(github.dispatches).toHaveLength(3);
      expect(github.dispatches.at(-1)?.inputs).toMatchObject({ event: 'pull_request', action: 'synchronize', head_sha: SHA_3 });

      // While the Action's own pause holds, unticking the box reviews nothing, and the check names both.
      const token = await oidcToken({ claims: { repository_id: String(REPOSITORY_ID), run_id: '9002' } });
      const report = await postToken({ path: '/state/report', token, body: { owner: OWNER, repo: REPO, pr: pr.number, pause: { reason: 'Round cap reached.' } } });
      expect(report.status).toBe(200);
      await pr.stub.runCompleted(key('d-resumed'), 9002, 'success');
      await edit([], ['pause']);
      github.head = SHA_5;
      await pr.send('pull_request', pr.push(SHA_5));
      await runDurableObjectAlarm(pr.stub);
      expect(github.checkRuns.at(-1)?.output).toEqual({
        title: 'Automatic review paused',
        summary: 'Round cap reached. Automatic review is paused by the **Pause automatic reviews** box, so this commit waits. '
          + "Tick **Review now** or **Review again**, whichever Manki's settings comment shows, to review it.",
      });
      await edit(['pause'], []);
      expect(github.dispatches).toHaveLength(3);
      expect(await state()).toMatchObject({ queue: [], active: [], settings: { paused: false } });

      expect(github.checkRuns.map((check) => check.head_sha)).toEqual([SHA_1, SHA_4, SHA_3, SHA_5]);
      expect((await workRows(pr.stub)).filter((row) => row.kind === 'settings').map((row) => row.note)).toEqual([
        'paused', 'resumed', 'paused', 'again review work 9', 'resumed', 'paused', 'resumed, queued work 16', 'paused', 'resumed',
      ]);
    });

    it('lets a push review go on when Pause is lifted while its paused check posts', async () => {
      const { pr, github, state, edit } = setup();
      await edit([], ['pause']);
      // The settings lane can apply an untick in the same alarm while the state lane waits on the paused check. That
      // untick sees the push review in flight and queues no review of its own.
      const storage = await runInDurableObject(pr.stub, (_instance, ctx) => ctx.storage);
      github.onCheckRun = () => {
        storage.sql.exec(`UPDATE meta SET value = json_set(value, '$.settings.paused', json('false')) WHERE key = 'pr_state'`);
      };
      await pr.send('pull_request', pr.push(SHA_1));
      await runDurableObjectAlarm(pr.stub);
      expect(github.checkRuns).toMatchObject([{ head_sha: SHA_1, conclusion: 'action_required' }]);
      expect(await state()).toMatchObject({ settings: { paused: false } });
      expect(github.dispatches).toHaveLength(1);
      expect(github.dispatches[0].inputs).toMatchObject({ event: 'pull_request', head_sha: SHA_1 });
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ kind: 'review', head_sha: SHA_1, status: 'running' });
    });

    it('turns a queued push review into one review with every mode ticked, which a pause cannot drop', async () => {
      const { pr, github, state } = setup();
      await pr.send('pull_request', pr.push(SHA_1));
      const tick = async (before: string[], after: string[]) => {
        const payload = issueCommentEvent(boxes(after), {
          number: pr.number, action: 'edited', author: MANKI_AUTHOR, previousBody: boxes(before),
        });
        await pr.send('issue_comment', { ...payload, comment: { ...payload.comment!, id: SETTINGS } });
      };
      await tick([], ['again']);
      await tick(['again'], ['again', 'deeper']);
      await tick(['again', 'deeper'], ['again', 'deeper', 'pause']);
      // The settings lane takes one edit per alarm while the state lane waits for the box review.
      await runInDurableObject(pr.stub, async (_instance, ctx) => {
        ctx.storage.sql.exec(`UPDATE work SET check_at = ? WHERE kind = 'review'`, Date.now() + MINUTE);
      });
      for (let i = 0; i < 3; i++) await runDurableObjectAlarm(pr.stub);
      expect(await state()).toMatchObject({
        queue: [{ kind: 'review', event: 'issue_comment.edited', head_sha: SHA_1, modes: ['again', 'deeper'] }],
        settings: { paused: true },
      });
      advanceClock(MINUTE);
      await runDurableObjectAlarm(pr.stub);
      expect(github.dispatches).toHaveLength(1);
      expect(github.dispatches[0].inputs).toMatchObject({ event: 'issue_comment', action: 'edited', comment_id: String(SETTINGS) });
      expect(await state()).toMatchObject({ active: [{ kind: 'review', run_id: 9000, modes: ['again', 'deeper'] }] });
    });

    it('reviews a draft once on a Review this draft tick, while its pushes start nothing', async () => {
      const { pr, github, state, edit } = setup();
      github.draft = true;
      await pr.send('pull_request', pr.push(SHA_1));
      await runDurableObjectAlarm(pr.stub);
      expect(github.dispatches).toEqual([]);
      await edit([], ['draft']);
      expect(github.dispatches).toHaveLength(1);
      expect(await state()).toMatchObject({ active: [{ kind: 'review', event: 'issue_comment.edited', modes: ['draft'] }] });
    });

    it('reviews every push of a draft while Review every push is ticked, starting with its head', async () => {
      const { pr, github, state, edit } = setup();
      github.draft = true;
      const push = async (sha: string) => {
        github.head = sha;
        await pr.send('pull_request', pr.push(sha));
        await runDurableObjectAlarm(pr.stub);
      };
      await push(SHA_1);
      expect(await state()).toMatchObject({ settings: { paused: false, auto: false } });
      // Someone without write access starts nothing and gets the box put back.
      await edit([], ['auto'], 'mallory');
      expect(github.issueComments.get(SETTINGS)).toBe(boxes([]));
      expect([github.dispatches, (await state()).settings]).toEqual([[], { paused: false, auto: false }]);

      await edit([], ['auto'], 'alice', '2030-01-01T00:00:01Z');
      expect(await state()).toMatchObject({ settings: { paused: false, auto: true }, active: [{ kind: 'review', modes: ['draft'] }] });
      await pr.stub.runCompleted(key('d-auto-1'), 9000, 'success');
      await push(SHA_2);
      expect(github.dispatches.map(({ inputs }) => [inputs.event, inputs.head_sha])).toEqual([['issue_comment', undefined], ['pull_request', SHA_2]]);
      await pr.stub.runCompleted(key('d-auto-2'), 9001, 'success');

      // Pause keeps the box, and the box keeps Pause: a paused push waits as on any PR.
      await edit(['auto'], ['auto', 'pause']);
      expect(await state()).toMatchObject({ settings: { paused: true, auto: true } });
      await push(SHA_3);
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ status: 'skipped', note: 'pull request is paused' });
      // Someone else's untick is put back as it applies.
      await edit(['auto', 'pause'], ['pause'], 'mallory');
      expect(github.issueComments.get(SETTINGS)).toBe(boxes(['auto', 'pause']));

      // An untick stops it, and a tick from before the untick changes nothing.
      await edit(['auto'], [], 'alice', '2030-01-01T00:00:09Z');
      await edit([], ['auto'], 'alice', '2030-01-01T00:00:08Z');
      expect(await state()).toMatchObject({ settings: { auto: false } });
      await edit(['pause'], [], 'alice');
      await push(SHA_4);
      expect((await workRows(pr.stub)).filter((row) => row.kind === 'review').at(-1)).toMatchObject({ status: 'dropped', note: 'pull request is a draft' });

      // A head that has a review gets no second one from the tick.
      github.head = SHA_2;
      const dispatched = github.dispatches.length;
      await edit([], ['auto'], 'alice', '2030-01-01T00:00:10Z');
      expect(await state()).toMatchObject({ settings: { auto: true } });
      expect(github.dispatches).toHaveLength(dispatched);
    });

    it('leaves Review every push ticked when a push is dropped right before its tick is applied', async () => {
      const { pr, github, state } = setup();
      github.draft = true;
      const before = draftNotice(SHA_1);
      const after = before.replace('[ ] Review every', '[x] Review every');
      const payload = issueCommentEvent(after, { number: pr.number, action: 'edited', author: MANKI_AUTHOR, sender: { login: 'alice', type: 'User' }, previousBody: before });
      github.issueComments.set(SETTINGS, after);
      await pr.send('pull_request', pr.push(SHA_1));
      await pr.send('issue_comment', { ...payload, comment: { ...payload.comment!, id: SETTINGS, updated_at: new Date().toISOString() } });
      await runDurableObjectAlarm(pr.stub);
      await runDurableObjectAlarm(pr.stub);
      expect((await workRows(pr.stub)).filter((row) => row.kind === 'draft_notice')).toMatchObject([{ status: 'skipped', note: 'the draft notice no longer applies' }]);
      expect(github.issueComments.get(SETTINGS)).toContain('[x] Review every push');
      expect(await state()).toMatchObject({ settings: { auto: true } });
    });

    it('cancels the running review on a Cancel tick, which the cron then leaves alone', async () => {
      const { pr, github, state, edit } = setup();
      await pr.send('pull_request', pr.push(SHA_1));
      await runDurableObjectAlarm(pr.stub);
      // Only the App's own check on the review's head is Manki's. Another app's check of the same name stays.
      github.openChecks = [{ id: 69, head_sha: SHA_1, app_id: 15368 }, { id: 70, head_sha: SHA_1 }, { id: 71, head_sha: SHA_2 }];
      await edit([], ['cancel'], 'alice', new Date().toISOString(), progress);
      expect(github.cancels).toEqual([9000]);
      expect((await workRows(pr.stub))[0]).toMatchObject({ status: 'skipped', conclusion: 'cancelled', note: 'cancelled by alice, cancel requested' });
      expect(await pr.stub.catchUpState(SHA_1)).toBe('handled');
      expect(await pr.send('pull_request', pr.push(SHA_1, 'ready_for_review'))).toEqual({ accepted: true, effect: 'head already reviewed or under review' });
      expect(await state()).toMatchObject({ active: [] });
      // The run's post step cannot end its progress comment and check any more, so the Worker does.
      expect(github.issueComments.get(SETTINGS)).toBe(cancelled('alice'));
      expect(github.checkEdits).toEqual([cancelledCheck(70, 'alice')]);
      // A cancel GitHub fails is tried again, so the tick is not lost. A review with no queued head finds its check on the PR's head.
      await pr.send('issue_comment', pr.comment('@manki review'));
      await runDurableObjectAlarm(pr.stub);
      github.openChecks = [{ id: 72, head_sha: SHA_1 }];
      github.cancelStatuses = [500];
      await edit([], ['cancel'], 'alice', new Date().toISOString(), progress);
      expect(github.cancels).toEqual([9000, 9001]);
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ kind: 'settings', status: 'queued', errors: 1 });
      expect(github.issueComments.get(SETTINGS)).toBe(progress(['cancel']));
      advanceClock(backoff(0));
      await runDurableObjectAlarm(pr.stub);
      expect(github.cancels).toEqual([9000, 9001, 9001]);
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ kind: 'settings', status: 'done', note: 'cancel of work 3 requested' });
      expect(github.issueComments.get(SETTINGS)).toBe(cancelled('alice'));
      expect(github.checkEdits.slice(1)).toEqual([cancelledCheck(72, 'alice')]);

      // A Cancel made before the running review started leaves it alone.
      await pr.send('issue_comment', pr.comment('@manki review again'));
      await runDurableObjectAlarm(pr.stub);
      await edit([], ['cancel'], 'alice', new Date(Date.now() - MINUTE).toISOString());
      expect(github.cancels).toEqual([9000, 9001, 9001]);
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ kind: 'settings', status: 'done', note: 'no review to cancel' });
      await pr.stub.runCompleted(key('d-again'), 9002, 'success');

      // With nothing running, a Cancel tick changes nothing.
      await edit([], ['cancel']);
      expect(github.cancels).toEqual([9000, 9001, 9001]);

      // A review cancelled while its run waits for a runner has only its waiting check, which ends as cancelled too.
      const waiting = setup();
      await waiting.pr.send('pull_request', waiting.pr.push(SHA_1));
      await runDurableObjectAlarm(waiting.pr.stub);
      await waiting.edit([], ['cancel'], 'alice', new Date().toISOString(), progress);
      expect(waiting.github.waitingChecks).toMatchObject([{
        id: 500, status: 'completed', conclusion: 'cancelled',
        output: { title: 'Review not started', summary: 'Manki did not start the review of `1111111`: cancelled by alice, cancel requested.' },
      }]);
      expect((await workRows(waiting.pr.stub))[0]).toMatchObject({ check_id: null });
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ kind: 'settings', status: 'done', note: 'no review to cancel' });
    });

    it('starts the steps that do not fit the subrequest limit of one alarm in the alarms that follow, and drops none', async () => {
      const { pr, github, edit } = setup();
      Object.assign(github, { config: 'skip_authors: ["Dependabot[bot]"]', author: 'dependabot[bot]' });
      const fetches = vi.mocked(fetch).mock.calls;
      const alarmAt = () => runInDurableObject(pr.stub, (_instance, state) => state.storage.getAlarm());
      await pr.send('pull_request', pr.push(SHA_1));
      await runDurableObjectAlarm(pr.stub);
      await pr.send('issue_comment', pr.comment('@manki explain'));
      await runDurableObjectAlarm(pr.stub);
      await edit([], ['pause']);
      // The review runs past its timeout, and its progress comment is the oldest of Manki's newest five. The chat run never started.
      github.runs.set(9000, { status: 'in_progress', run_started_at: new Date().toISOString() });
      for (const id of [1400, 1401, 1402, 1403]) github.issueComments.set(id, id === 1400 ? progress() : 'An answer.\n<!-- manki -->');
      github.openChecks = [{ id: 70, head_sha: SHA_1 }];
      advanceClock(RUNNING_RUN_TIMEOUT_MS + 1);

      // A push the pause skips, a bot's push a skip rule matches, 17 commands, a help command and a Cancel tick all arrive before the next alarm.
      github.head = SHA_3;
      await pr.send('pull_request', pr.push(SHA_2));
      await pr.send('pull_request', pr.botPush(SHA_3));
      const ask = pr.comment('@manki explain');
      for (let id = 2001; id <= 2017; id++) await pr.send('issue_comment', { ...ask, comment: { ...ask.comment!, id } });
      await pr.send('issue_comment', pr.comment('@manki help'));
      const tick = issueCommentEvent(boxes(['pause', 'cancel']), {
        number: pr.number, action: 'edited', author: MANKI_AUTHOR, sender: { login: 'alice', type: 'User' }, previousBody: boxes(['pause']),
      });
      github.issueComments.set(SETTINGS, boxes(['pause', 'cancel']));
      await pr.send('issue_comment', { ...tick, comment: { ...tick.comment!, id: SETTINGS, updated_at: new Date().toISOString() } });

      const spent: number[] = [];
      while (spent.length < 10 && (await alarmAt())! <= Date.now()) {
        const before = fetches.length;
        await runDurableObjectAlarm(pr.stub);
        spent.push(fetches.length - before);
      }
      for (const calls of spent) expect(calls).toBeLessThanOrEqual(SUBREQUEST_LIMIT);
      // Each alarm that left a step waiting set the next one at once, until nothing was left to start.
      expect(spent.length).toBeGreaterThan(1);
      expect(spent.length).toBeLessThan(10);
      expect(github.cancels).toEqual([9000, 9001]);
      expect(github.checkEdits).toMatchObject([{ id: 70, body: { conclusion: 'cancelled', output: { title: 'Review stopped' } } }]);
      // The bot's push adds no skipped check over the one that tells of the pause.
      expect(github.checkRuns).toMatchObject([{ head_sha: SHA_3, conclusion: 'action_required', output: { title: 'Automatic review paused' } }]);
      expect(github.reactions).toEqual([`issues/${COMMENT_ID}`, ...Array.from({ length: 17 }, (_, index) => `issues/${2001 + index}`)]);
      expect(github.comments).toContain(`${HELP_REPLY}\n<!-- manki-answered:${COMMENT_ID} -->`);
      const rows = await workRows(pr.stub);
      expect(rows.filter((row) => row.status === 'dropped' || row.status === 'failed')).toEqual([]);
      expect(rows.filter((row) => row.lane !== 'chat')).toMatchObject([
        { kind: 'review', head_sha: SHA_1, status: 'timed_out' },
        { kind: 'settings', status: 'done', note: 'paused' },
        { kind: 'review', head_sha: SHA_3, status: 'skipped', note: 'pull request is paused' },
        { kind: 'bot_push', status: 'skipped', note: 'matches the skip rule for author dependabot[bot], no check added' },
        { kind: 'help', status: 'done' },
        { kind: 'settings', status: 'done', note: 'no review to cancel' },
      ]);
      // The chat run that never started was cancelled and started again, and the 17 commands wait behind it.
      expect(rows.filter((row) => row.lane === 'chat').map((row) => row.status)).toEqual(['running', ...Array<string>(17).fill('queued')]);
    });

    it('replaces a running review on Deeper review, and on Review again only once the head moved', async () => {
      const { pr, github, state, edit } = setup();
      /** A running review's progress comment with the review boxes, and the status line `status`. */
      const running = (status: string) => (ticked: string[] = []) => ['**Review in progress**', '<!-- manki-bot -->', '', '---',
        `Last reviewed \`1111111\` · head \`1111111\` · ${status}`,
        ...(['pause', 'again', 'deeper', 'cancel'] as const).map((box) => `- [${ticked.includes(box) ? 'x' : ' '}] ${box} <!-- manki-box:${box} -->`),
        '<!-- manki-settings -->'].join('\n');
      /**
       * `running` once the review was replaced, as `headline` says: the progress folded away, the block kept without Cancel.
       * The status says the box's review is starting once its run is dispatched.
       */
      const replaced = (headline: string, ticked: string, head: string) => [`**${headline}**`, '', '<details><summary>Original progress</summary>', '',
        '**Review in progress**', '<!-- manki-bot -->', '', '</details>', '', '<!-- manki-review-cancelled -->', '', '---',
        `Last reviewed \`1111111\` · head \`${head.slice(0, 7)}\` · ${ticked} requested by \`@alice\`, starting…`,
        ...(['pause', 'again', 'deeper'] as const).map((box) => `- [${box === ticked ? 'x' : ' '}] ${box} <!-- manki-box:${box} -->`),
        '<!-- manki-settings -->'].join('\n');
      const reviewing = running('review running');
      await pr.send('pull_request', pr.push(SHA_1));
      await runDurableObjectAlarm(pr.stub);

      // Before progress appears, the settings comment that was ticked links to the dispatched run.
      const ended = (status: string) => (ticked: string[] = []) => running(status)(ticked).replace('**Review in progress**', '**Review complete**\n<!-- manki-review-complete -->');
      await edit([], ['again'], 'alice', new Date().toISOString(), ended('up to date'));
      const link = `https://github.com/${OWNER}/${REPO}/actions/runs/9000`;
      expect(github.issueComments.get(SETTINGS)).toBe(ended(`[review already queued or running](${link}) for \`1111111\``)());

      // On the head it is already reviewing, Review again leaves the review running and says so.
      await edit([], ['again'], 'alice', new Date().toISOString(), reviewing);
      expect(github.cancels).toEqual([]);
      expect(github.issueComments.get(SETTINGS)).toBe(running('already reviewing `1111111`')());
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ kind: 'settings', status: 'done', note: 'already reviewing 1111111' });
      expect(await state()).toMatchObject({ active: [{ kind: 'review', run_id: 9000 }], queue: [] });
      // A box ticked on an ended review's comment is unticked there too, next to the running review's comment.
      github.issueComments.set(1400, reviewing());
      await edit([], ['again'], 'alice', new Date().toISOString(), ended('up to date'));
      expect(github.issueComments.get(SETTINGS)).toBe(ended('already reviewing `1111111`')());
      expect(github.issueComments.get(1400)).toBe(running('already reviewing `1111111`')());
      github.issueComments.delete(1400);

      // Once the head moved, Review again replaces the review with one of the new head.
      github.head = SHA_2;
      github.openChecks = [{ id: 70, head_sha: SHA_1 }];
      await edit([], ['again'], 'alice', new Date().toISOString(), reviewing);
      expect(github.cancels).toEqual([9000]);
      const newCommits = 'Review replaced by a review of the new commits requested by `@alice`.';
      // The status line names the head the new review starts on.
      expect(github.issueComments.get(SETTINGS)).toBe(replaced(newCommits, 'again', SHA_2));
      expect(github.checkEdits).toEqual([{ id: 70, body: { status: 'completed', conclusion: 'cancelled', output: { title: 'Review cancelled', summary: newCommits } } }]);
      expect(await state()).toMatchObject({ active: [{ kind: 'review', run_id: 9001, modes: ['again'] }] });

      // Deeper review replaces the running review right away, on any head. The replaced review came from a box, and its
      // check on the head it reviews is completed even after the PR moved on.
      github.head = SHA_3;
      github.openChecks = [{ id: 71, head_sha: SHA_2 }];
      await edit([], ['deeper'], 'alice', new Date().toISOString(), reviewing);
      expect(github.cancels).toEqual([9000, 9001]);
      const deeper = 'Review replaced by a deeper review requested by `@alice`.';
      expect(github.issueComments.get(SETTINGS)).toBe(replaced(deeper, 'deeper', SHA_3));
      expect(github.checkEdits.at(-1)).toEqual({ id: 71, body: { status: 'completed', conclusion: 'cancelled', output: { title: 'Review cancelled', summary: deeper } } });
      expect(await state()).toMatchObject({ active: [{ kind: 'review', run_id: 9002, modes: ['deeper'] }] });
      expect((await workRows(pr.stub)).filter((row) => row.kind === 'settings').map((row) => row.note).slice(-2))
        .toEqual(['replacing work 1 requested, again review work 6', 'replacing work 6 requested, deeper review work 8']);
    });

    it('shows a review asked for by a box as starting once its run is dispatched, on Manki\'s settings comment only', async () => {
      const { pr, github, edit } = setup();
      // Both boxes ticked in one edit ask for one review, named by their labels. The PR moved on since the comment was
      // written, as after a pause, so the status line names the head the review starts on.
      github.head = SHA_2;
      await edit([], ['deeper', 'draft'], 'alice', new Date().toISOString(), progress);
      expect(github.dispatches).toHaveLength(1);
      expect(github.issueComments.get(SETTINGS)).toBe(progress(['deeper', 'draft'], 'Deeper review and Review this draft requested by `@alice`, starting…', SHA_2));
      // Without a head, the status line keeps the one it names.
      expect(withSettingsStatus(progress([], 'review running', SHA_2), 'up to date', [])).toBe(progress([], 'up to date', SHA_2));
      github.head = SHA_1;
      await pr.stub.runCompleted(key('d-deeper'), 9000, 'success');

      // A dispatch GitHub fails shows nothing until the retry starts the run.
      github.dispatchStatuses = [500];
      await edit([], ['deeper'], 'alice', new Date().toISOString(), progress);
      expect(github.issueComments.get(SETTINGS)).toBe(progress(['deeper']));
      advanceClock(DISPATCH_BACKOFF_MS[0]);
      await runDurableObjectAlarm(pr.stub);
      expect(github.dispatches).toHaveLength(3);
      expect(github.issueComments.get(SETTINGS)).toBe(progress(['deeper'], 'Deeper review requested by `@alice`, starting…'));
      await pr.stub.runCompleted(key('d-retry'), 9001, 'success');

      // Someone else's comment, or a status edit GitHub fails, changes nothing, and the review still runs.
      github.commentAuthors.set(SETTINGS, 'mallory');
      await edit([], ['deeper'], 'alice', new Date().toISOString(), progress);
      expect(github.issueComments.get(SETTINGS)).toBe(progress(['deeper']));
      github.commentAuthors.delete(SETTINGS);
      await pr.stub.runCompleted(key('d-other'), 9002, 'success');
      github.deletedComments.add(SETTINGS);
      await edit([], ['deeper'], 'alice', new Date().toISOString(), progress);
      expect(github.issueComments.get(SETTINGS)).toBe(progress(['deeper']));
      expect((await workRows(pr.stub)).filter((row) => row.kind === 'review').map((row) => row.status)).toEqual(['done', 'done', 'done', 'running']);
    });

    it('says in the status line that another PR is reviewed for the head, and unticks the box that asked each time', async () => {
      const { pr, github, edit } = setup();
      const lower = pr.number - 1;
      github.otherPulls = [{ number: lower }];
      const block = (ticked: string[], status: string) => ['---', `Last reviewed \`1111111\` · head \`1111111\` · ${status}`,
        ...['pause', 'again', 'deeper', 'draft'].map((box) => `- [${ticked.includes(box) ? 'x' : ' '}] ${box} <!-- manki-box:${box} -->`), '<!-- manki-settings -->'];
      const settled = (ticked: string[] = [], status = 'up to date') => ['**Review complete**', '<!-- manki-bot -->', '', ...block(ticked, status)].join('\n');
      const held = (ticked: string[] = []) => settled(ticked, `not reviewed, #${lower} has the same head commit`);
      // The box is ticked on an older settings comment, and a newer one shows the status too.
      github.issueComments.set(1600, settled());
      await edit([], ['deeper'], 'alice', new Date().toISOString(), settled);
      expect(github.dispatches).toEqual([]);
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ kind: 'review', status: 'skipped', note: `#${lower} has the same head commit` });
      expect(github.issueComments.get(SETTINGS)).toBe(held());
      expect(github.issueComments.get(1600)).toBe(held());
      // The status line stands for the note, so no comment is posted.
      expect(github.comments).toEqual([]);

      // Every later tick for the same head is unticked again.
      for (const box of ['again', 'deeper', 'draft', 'again']) {
        await edit([], [box], 'alice', new Date().toISOString(), held);
        expect(github.issueComments.get(SETTINGS)).toBe(held());
        expect(github.issueComments.get(1600)).toBe(held());
      }
      // A push of that head changes nothing more.
      await pr.send('pull_request', pr.push(SHA_1));
      await runDurableObjectAlarm(pr.stub);
      expect(github.issueComments.get(SETTINGS)).toBe(held());
      expect(github.comments).toEqual([]);

      // A review command gets the note below it, also with the status line set. Its comment is a person's and is never edited.
      const command = ['@manki review', '', ...block(['again'], 'up to date')].join('\n');
      github.issueComments.set(COMMENT_ID, command);
      github.commentAuthors.set(COMMENT_ID, 'alice');
      await pr.send('issue_comment', pr.comment(command));
      await runDurableObjectAlarm(pr.stub);
      expect(github.comments).toEqual([expect.stringContaining(`Manki reviews #${lower} and not this pull request`)]);
      expect(github.issueComments.get(COMMENT_ID)).toBe(command);
      expect(github.dispatches).toEqual([]);
      expect((await workRows(pr.stub)).filter((row) => row.kind === 'review').map((row) => row.status)).toEqual(Array(7).fill('skipped'));
    });

    it('falls back to Manki\'s newest running progress comment on a cancel, and skips the comment cleanly when there is none', async () => {
      const { pr, github, edit } = setup();
      await pr.send('pull_request', pr.push(SHA_1));
      await runDurableObjectAlarm(pr.stub);
      // The ticked comment is an ended review's, so the running review's comment is looked up. A look-alike from someone else is not Manki's.
      github.issueComments.set(1400, progress());
      github.issueComments.set(1401, progress());
      github.commentAuthors.set(1401, 'mallory');
      github.openChecks = [{ id: 70, head_sha: SHA_1 }];
      await edit([], ['cancel']);
      expect(github.issueComments.get(1400)).toBe(cancelled('alice'));
      expect(github.issueComments.get(1401)).toBe(progress());
      expect(github.issueComments.get(SETTINGS)).toBe(boxes(['cancel']));
      expect(github.checkEdits).toEqual([cancelledCheck(70, 'alice')]);

      // With no running progress comment, only the check is completed, and the cancel is not tried again.
      await pr.send('issue_comment', pr.comment('@manki review'));
      await runDurableObjectAlarm(pr.stub);
      github.openChecks = [{ id: 71, head_sha: SHA_1 }];
      await edit([], ['cancel']);
      expect(github.issueComments.get(1401)).toBe(progress());
      expect(github.checkEdits.slice(1)).toEqual([cancelledCheck(71, 'alice')]);
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ kind: 'settings', status: 'done', note: 'cancel of work 3 requested' });

      // A comment list GitHub fails still completes the check, and the cancel stands.
      await pr.send('issue_comment', pr.comment('@manki review again'));
      await runDurableObjectAlarm(pr.stub);
      github.openChecks = [{ id: 72, head_sha: SHA_1 }];
      github.commentListStatus = 500;
      await edit([], ['cancel']);
      expect(github.cancels).toEqual([9000, 9001, 9002]);
      expect(github.checkEdits.slice(2)).toEqual([cancelledCheck(72, 'alice')]);
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ kind: 'settings', status: 'done', note: 'cancel of work 5 requested' });

      // A comment still in progress from before the run is a dead run's, so the running review's comment is marked instead.
      github.commentListStatus = 200;
      await pr.send('issue_comment', pr.comment('@manki review once more'));
      await runDurableObjectAlarm(pr.stub);
      github.issueComments.set(1402, progress());
      github.commentCreated.set(SETTINGS, new Date(Date.now() - 60 * MINUTE).toISOString());
      await edit([], ['cancel'], 'alice', new Date().toISOString(), progress);
      expect(github.issueComments.get(SETTINGS)).toBe(progress(['cancel']));
      expect(github.issueComments.get(1402)).toBe(cancelled('alice'));

      // A run adopted minutes after its dispatch response was lost started at the first attempt, so its comment is still its own.
      github.head = SHA_2;
      github.dispatchStatuses = [502, 502];
      await pr.send('pull_request', pr.push(SHA_2), 'd-lost');
      await runDurableObjectAlarm(pr.stub);
      github.issueComments.set(1403, progress());
      github.commentCreated.set(1403, new Date().toISOString());
      advanceClock(DISPATCH_BACKOFF_MS[0]);
      await runDurableObjectAlarm(pr.stub);
      const title = `Manki pull_request.synchronize on #${pr.number} (d-lost)`;
      github.listedRuns = [{ id: 7003, display_title: title, created_at: new Date().toISOString(), actor: { login: 'manki-review[bot]' } }];
      github.runs.set(7003, { status: 'in_progress', event: 'workflow_dispatch', display_title: title, actor: { login: 'manki-review[bot]' } });
      advanceClock(DISPATCH_BACKOFF_MS[1]);
      await runDurableObjectAlarm(pr.stub);
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ status: 'running', run_id: 7003, note: 'recovered the run of an earlier attempt' });
      await edit([], ['cancel'], 'alice', new Date().toISOString(), progress);
      expect(github.cancels.at(-1)).toBe(7003);
      expect(github.issueComments.get(1403)).toBe(cancelled('alice'));
    });

    it('puts back the boxes as they apply after someone without write access changed them, looking them up once', async () => {
      const { pr, github, state, edit } = setup();
      await edit([], ['pause', 'again'], 'mallory');
      expect(github.issueComments.get(SETTINGS)).toBe(boxes([]));
      expect(await state()).toMatchObject({ queue: [], active: [], settings: { paused: false } });
      expect((await workRows(pr.stub)).map((row) => [row.kind, row.status, row.note])).toEqual([['settings', 'skipped', 'commenter has no write access']]);
      // A tick and an untick in a row leave Pause as it applies, not as the first revert left it.
      await edit([], ['pause'], 'mallory');
      await edit(['pause'], [], 'mallory');
      expect(github.issueComments.get(SETTINGS)).toBe(boxes([]));
      // An untick of a writer's Pause is put back ticked.
      await edit([], ['pause']);
      await edit(['pause'], [], 'mallory');
      expect(github.issueComments.get(SETTINGS)).toBe(boxes(['pause']));
      expect(await state()).toMatchObject({ settings: { paused: true } });
      expect(github.permissionReads).toEqual(['mallory', 'alice']);
      expect(github.dispatches).toEqual([]);
    });

    /** A message of Manki's that names a step, with the box `box` below it, ticked when `ticked` holds it. */
    const note = (box: string, label: string) => (ticked: string[] = []) => ['**Approval held:** comment `/manki review`.', '',
      '<!-- manki-issue-box -->', `- [${ticked.includes(box) ? 'x' : ' '}] ${label} <!-- manki-box:${box} -->`, '', '<!-- manki -->'].join('\n');
    const again = note('again', 'Review again');
    const run = `https://github.com/${OWNER}/${REPO}/actions/runs/9000`;
    const reset = (ticked: string[] = []) => again(ticked).replace('<!-- manki-box:again -->',
      `<!-- manki-box:again -->\n  Manki reset this box because [a review of \`1111111\`](${run}) was already queued or running. <!-- manki-review-run -->`);
    const settled = (login: string) => again().replace('- [ ] Review again <!-- manki-box:again -->', `Review again requested by \`@${login}\``);

    it('asks for a review on a writer\'s tick of a box in another message of Manki\'s, and puts back anyone else\'s tick', async () => {
      const { pr, github, state, edit } = setup();
      // Someone without write access gets the box put back, and nothing a settings tick would not give them.
      await edit([], ['again'], 'mallory', new Date().toISOString(), again);
      expect(github.issueComments.get(SETTINGS)).toBe(again());
      expect((await workRows(pr.stub)).map((row) => [row.kind, row.status, row.note])).toEqual([['settings', 'skipped', 'commenter has no write access']]);
      expect([github.dispatches, github.checkRuns, github.waitingChecks]).toEqual([[], [], []]);
      expect(github.mints.flatMap((mint) => Object.keys(mint.permissions)).filter((name) => name === 'actions' || name === 'checks')).toEqual([]);

      // A writer's Review again asks for one review of that message, and its run names who asked in place of the box.
      await edit([], ['again'], 'alice', new Date().toISOString(), again);
      expect(github.dispatches.map((dispatch) => dispatch.inputs)).toMatchObject([{ event: 'issue_comment', action: 'edited', comment_id: String(SETTINGS) }]);
      expect(await state()).toMatchObject({ active: [{ kind: 'review', event: 'issue_comment.edited', modes: ['again'] }] });
      expect(github.issueComments.get(SETTINGS)).toBe(again(['again']));
      await pr.stub.runCompleted(key('d-again'), 9000, 'success');

      // Any other box is dispatched as the edited comment, for a writer only. One tick is one item, and a redelivery adds none.
      const check = note('check', 'Check approval');
      await edit([], ['check'], 'mallory', new Date().toISOString(), check);
      expect(github.issueComments.get(SETTINGS)).toBe(check());
      const tick = { ...issueCommentEvent(check(['check']), { number: pr.number, action: 'edited', author: MANKI_AUTHOR, previousBody: check() }) };
      github.issueComments.set(SETTINGS, check(['check']));
      const ticked = { ...tick, comment: { ...tick.comment!, id: SETTINGS } };
      expect(await pr.send('issue_comment', ticked, 'd-check')).toMatchObject({ accepted: true });
      expect(await pr.send('issue_comment', ticked, 'd-check')).toEqual({ accepted: false, reason: 'duplicate delivery' });
      await runDurableObjectAlarm(pr.stub);
      expect(github.dispatches.map((dispatch) => dispatch.inputs).at(-1)).toMatchObject({ event: 'issue_comment', action: 'edited', comment_id: String(SETTINGS), delivery_id: 'd-check' });
      expect(github.issueComments.get(SETTINGS)).toBe(check(['check']));
      expect((await workRows(pr.stub)).slice(-2).map((row) => [row.lane, row.kind, row.status, row.note])).toEqual([
        ['state', 'comment', 'skipped', 'commenter has no write access'],
        ['state', 'comment', 'running', 'dispatched'],
      ]);
      expect(github.permissionReads).toEqual(['mallory', 'alice']);
    });

    it('reviews a closed or merged PR on a writer\'s tick of a box in another message of Manki\'s', async () => {
      const { pr, github, edit } = setup();
      github.prState = 'closed';
      await edit([], ['again'], 'alice', new Date().toISOString(), again);
      expect(github.dispatches.map((dispatch) => dispatch.inputs)).toMatchObject([{ event: 'issue_comment', action: 'edited', comment_id: String(SETTINGS) }]);
      expect((await workRows(pr.stub)).map((row) => [row.kind, row.status])).toEqual([['settings', 'done'], ['review', 'running']]);
    });

    it('settles a Review again tick in another message of Manki\'s that no run answers, and replaces a review of an old head', async () => {
      const { pr, github, edit } = setup();
      // A review command waits behind the settings lane, so the tick joins it and its run answers the command.
      await pr.send('issue_comment', pr.comment('@manki review'));
      await runInDurableObject(pr.stub, async (_instance, ctx) => {
        ctx.storage.sql.exec(`UPDATE work SET check_at = ? WHERE kind = 'review'`, Date.now() + MINUTE);
      });
      // The box line is replaced in the message as it is when settled, so a box ticked meanwhile stays ticked.
      const checked = (body: string) => `${body}\n<!-- manki-issue-box -->\n- [x] Check approval <!-- manki-box:check -->`;
      const payload = issueCommentEvent(again(['again']), { number: pr.number, action: 'edited', author: MANKI_AUTHOR, previousBody: again() });
      github.issueComments.set(SETTINGS, checked(again(['again'])));
      await pr.send('issue_comment', { ...payload, comment: { ...payload.comment!, id: SETTINGS } });
      await runDurableObjectAlarm(pr.stub);
      expect(github.issueComments.get(SETTINGS)).toBe(checked(settled('alice')));
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ kind: 'settings', status: 'done', note: 'again review in work 1' });
      advanceClock(MINUTE);
      await runDurableObjectAlarm(pr.stub);
      expect(github.dispatches.map((dispatch) => dispatch.inputs)).toMatchObject([{ event: 'issue_comment', action: 'created', comment_id: String(COMMENT_ID) }]);

      // Once progress appears, a further tick updates its status line and clears the earlier notice.
      await edit([], ['again'], 'alice', new Date().toISOString(), again);
      expect(github.issueComments.get(SETTINGS)).toBe(reset());
      github.issueComments.set(1400, progress());
      await edit([], ['again'], 'alice', new Date().toISOString(), reset);
      expect(github.cancels).toEqual([]);
      expect(github.issueComments.get(SETTINGS)).toBe(again());
      expect(github.issueComments.get(1400)).toBe(progress([], 'already reviewing `1111111`'));
      expect((await workRows(pr.stub)).at(-1)).toMatchObject({ kind: 'settings', status: 'done', note: 'already reviewing 1111111' });

      // Once the head moved, the tick replaces the running review with one of that message, whose run settles the box.
      github.head = SHA_2;
      await edit([], ['again'], 'alice', new Date().toISOString(), again);
      expect(github.cancels).toEqual([9000]);
      expect(github.dispatches.map((dispatch) => dispatch.inputs).at(-1)).toMatchObject({ event: 'issue_comment', action: 'edited', comment_id: String(SETTINGS) });
      expect(github.issueComments.get(SETTINGS)).toBe(again(['again']));
    });

    it('puts back or settles a box ticked in Manki\'s review or review comment through the endpoints of each', async () => {
      const { pr, github, state } = setup();
      /** Delivers the edit of Manki's review or review comment from `before` to `after`, by `login` as the webhook names the editor. */
      const tick = async (event: 'pull_request_review' | 'pull_request_review_comment', before: string, after: string, login: string) => {
        const payload = event === 'pull_request_review'
          ? { ...reviewEvent('edited', { user: MANKI_AUTHOR, node_id: 'PRR_1', body: after }, { number: pr.number }), sender: MANKI_AUTHOR }
          : { ...reviewCommentEvent(after, { user: MANKI_AUTHOR }, 'edited', { number: pr.number }), sender: { login, type: 'User' } };
        if (event === 'pull_request_review') github.reviews.set(REVIEW_ID, after);
        else github.reviewComments.set(COMMENT_ID, { user: { login: 'manki-review[bot]' }, body: after });
        const route = routeDelivery(event, { ...payload, changes: { body: { from: before } } });
        if (route.type !== 'work') throw new Error(`Route ${route.type} is not for the coordinator`);
        await pr.stub.receive(key(crypto.randomUUID()), { ...route, work: { ...route.work, sender: login } });
        await runDurableObjectAlarm(pr.stub);
        await runDurableObjectAlarm(pr.stub);
      };
      await tick('pull_request_review', again(), again(['again']), 'mallory');
      expect(github.reviews.get(REVIEW_ID)).toBe(again());

      await pr.send('issue_comment', pr.comment('@manki review'));
      await runInDurableObject(pr.stub, async (_instance, ctx) => {
        ctx.storage.sql.exec(`UPDATE work SET check_at = ? WHERE kind = 'review'`, Date.now() + MINUTE);
      });
      await tick('pull_request_review', again(), again(['again']), 'alice');
      expect(github.reviews.get(REVIEW_ID)).toBe(settled('alice'));
      advanceClock(MINUTE);
      await runDurableObjectAlarm(pr.stub);

      // GitHub has the run but it has yet to post progress. Repeated ticks leave one link and a usable box.
      for (const render of [again, reset]) {
        await tick('pull_request_review', render(), render(['again']), 'alice');
        expect(github.reviews.get(REVIEW_ID)).toBe(reset());
      }
      expect(github.cancels).toEqual([]);
      expect(github.dispatches).toHaveLength(1);
      expect(await state()).toMatchObject({ active: [{ kind: 'review', run_id: 9000 }], queue: [] });
      await pr.stub.runCompleted(key('d-command'), 9000, 'success');

      // With no review queued, the tick asks for a review of Manki's review, whose run settles the box.
      await tick('pull_request_review', reset(), reset(['again']), 'alice');
      expect(github.dispatches.map((dispatch) => dispatch.inputs).at(-1)).toMatchObject({ event: 'pull_request_review', action: 'edited', review_id: String(REVIEW_ID) });
      expect(await state()).toMatchObject({ active: [{ kind: 'review', event: 'pull_request_review.edited', modes: ['again'] }] });
      expect(github.reviews.get(REVIEW_ID)).toBe(reset(['again']));
      await pr.stub.runCompleted(key('d-review'), 9001, 'success');

      const dismiss = note('dismiss', 'Dismiss this finding');
      await tick('pull_request_review_comment', dismiss(), dismiss(['dismiss']), 'mallory');
      expect(github.reviewComments.get(COMMENT_ID)?.body).toBe(dismiss());
      await tick('pull_request_review_comment', dismiss(), dismiss(['dismiss']), 'alice');
      expect(github.dispatches.map((dispatch) => dispatch.inputs).at(-1)).toMatchObject({ event: 'pull_request_review_comment', action: 'edited', comment_id: String(COMMENT_ID) });
      expect(github.reviewComments.get(COMMENT_ID)?.body).toBe(dismiss(['dismiss']));
      expect((await workRows(pr.stub)).map((row) => [row.kind, row.status])).toEqual([
        ['settings', 'skipped'], ['review', 'done'], ['settings', 'done'], ['settings', 'done'], ['settings', 'done'],
        ['settings', 'done'], ['review', 'done'], ['thread', 'skipped'], ['thread', 'running'],
      ]);
    });

    it('ignores a Pause change older than the last one applied, such as a late redelivery, and still applies its other boxes', async () => {
      const { pr, github, state, edit } = setup();
      await edit(['pause'], [], 'alice', '2030-01-01T00:00:02Z');
      await edit([], ['pause', 'again'], 'alice', '2030-01-01T00:00:01Z');
      expect(await state()).toMatchObject({ settings: { paused: false } });
      expect(github.dispatches).toHaveLength(1);
      expect((await workRows(pr.stub)).filter((row) => row.kind === 'settings').map((row) => row.note))
        .toEqual(['nothing changed', 'pause older than the last pause change, again review work 3']);
    });
  });

  it('polls a run every two minutes as a safety net and ends it once completed', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(await runInDurableObject(pr.stub, (_instance, state) => state.storage.getAlarm())).toBe(Date.now() + POLL_MS);

    github.runs.set(9000, { status: 'in_progress', run_started_at: new Date().toISOString() });
    advanceClock(POLL_MS);
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running', check_at: Date.now() + POLL_MS }]);

    github.runs.set(9000, { status: 'completed', conclusion: 'cancelled' });
    advanceClock(POLL_MS);
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'done', conclusion: 'cancelled', note: 'run completed (poll)' }]);
  });

  it('ends an item whose run was deleted', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    github.runs.delete(9000);
    advanceClock(POLL_MS);
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'done', note: 'run deleted' }]);
  });

  it('cancels a run that never started, dispatches it once more, then moves the lane on', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('issue_comment', pr.comment('@manki explain'), 'd-explain');
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    advanceClock(QUEUED_RUN_TIMEOUT_MS + 1);
    await runDurableObjectAlarm(pr.stub);
    expect(github.cancels).toEqual([9000]);
    expect(github.dispatches.map((dispatch) => dispatch.inputs.delivery_id)).toEqual(['d-explain', 'd-explain']);
    expect(logged(log, 'coordinator_requeued')).toMatchObject([{ run_id: 9000, reason: 'run never started' }]);
    expect(await workRows(pr.stub)).toMatchObject([
      { status: 'running', run_id: 9001, requeues: 1, attempts: 1 },
      { status: 'queued' },
    ]);

    advanceClock(QUEUED_RUN_TIMEOUT_MS + 1);
    await runDurableObjectAlarm(pr.stub);
    expect(github.cancels).toEqual([9000, 9001]);
    expect(await workRows(pr.stub)).toMatchObject([
      { status: 'timed_out', note: 'run never started, cancel requested', run_id: 9001 },
      { status: 'running', run_id: 9002 },
    ]);
  });

  it('cancels a run that went past its timeout, and ends its progress comment and check', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    github.runs.set(9000, { status: 'in_progress', run_started_at: new Date().toISOString() });
    // The run's progress comment and check. The post step of a run the Worker cancelled can no longer end them.
    const progress = '**Review in progress**\n<!-- manki-bot -->';
    github.issueComments.set(1400, progress);
    github.commentCreated.set(1400, new Date().toISOString());
    github.openChecks = [{ id: 70, head_sha: SHA_1 }];
    advanceClock(RUNNING_RUN_TIMEOUT_MS + 1);
    await runDurableObjectAlarm(pr.stub);
    expect(github.cancels).toEqual([9000]);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'timed_out', note: 'run went past its timeout, cancel requested' }]);
    const headline = 'Review stopped: it ran longer than 40 minutes.';
    expect(github.issueComments.get(1400)).toBe(
      `**${headline}**\n\n<details><summary>Original progress</summary>\n\n${progress}\n\n</details>\n\n<!-- manki-review-cancelled -->`,
    );
    expect(github.checkEdits).toEqual([
      { id: 70, body: { status: 'completed', conclusion: 'cancelled', output: { title: 'Review stopped', summary: headline } } },
    ]);

    // A run cancelled at the deadline, because its end was never seen, says that instead.
    github.head = SHA_2;
    await pr.send('pull_request', pr.push(SHA_2));
    await runDurableObjectAlarm(pr.stub);
    github.issueComments.set(1401, progress);
    github.commentCreated.set(1401, new Date().toISOString());
    github.openChecks = [{ id: 71, head_sha: SHA_2 }];
    github.runReadStatus = 500;
    advanceClock(RUN_DEADLINE_MS + 1);
    await runDurableObjectAlarm(pr.stub);
    expect(github.cancels).toEqual([9000, 9001]);
    expect(github.issueComments.get(1401)).toContain('**Review stopped: no end of the run was seen within 75 minutes.**');
    expect(github.checkEdits.at(-1)).toMatchObject({ id: 71, body: { output: { title: 'Review stopped' } } });
  });

  it('retries a failed dispatch after a backoff and adopts the run of an attempt whose response was lost', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.dispatchStatuses = [502];
    await pr.send('pull_request', pr.push(SHA_1), 'd-lost');
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'dispatching', attempts: 1, lease_until: Date.now() + DISPATCH_BACKOFF_MS[0] }]);

    const event = `Manki pull_request.synchronize on #${pr.number}`;
    const run = (id: number, display_title: string, login = 'manki-review[bot]') =>
      ({ id, display_title, created_at: new Date().toISOString(), actor: { login } });
    github.listedRuns = [
      run(7001, `${event} (d-lost)`, 'alice'),
      run(7002, `${event} (d-other)`),
      run(7004, event),
      run(7003, `${event} (d-lost)`),
    ];
    advanceClock(DISPATCH_BACKOFF_MS[0]);
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(1);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running', run_id: 7003, note: 'recovered the run of an earlier attempt' }]);

    // A lost run that asked for its token before the retry gave the item its id, so the retry adopts it as well.
    const asked = pullRequest();
    const askedGitHub = fakeGitHub(asked.number);
    askedGitHub.dispatchStatuses = [502];
    await asked.send('pull_request', asked.push(SHA_1), 'd-asked');
    await runDurableObjectAlarm(asked.stub);
    const lost = run(7010, `Manki pull_request.synchronize on #${asked.number} (d-asked)`);
    askedGitHub.runs.set(lost.id, { status: 'queued', event: 'workflow_dispatch', ...lost });
    askedGitHub.listedRuns = [lost];
    const workflow_ref = `${OWNER}/${REPO}/.github/workflows/manki-dispatch.yml@refs/heads/main`;
    const token = await oidcToken({ claims: { repository_id: String(REPOSITORY_ID), workflow_ref, run_id: String(lost.id) } });
    expect((await postToken({ token, body: { owner: OWNER, repo: REPO } })).status).toBe(200);
    advanceClock(DISPATCH_BACKOFF_MS[0]);
    await runDurableObjectAlarm(asked.stub);
    expect(askedGitHub.dispatches).toHaveLength(1);
    expect(await workRows(asked.stub)).toMatchObject([{ status: 'running', run_id: 7010, note: 'recovered the run of an earlier attempt' }]);
  });

  it('dispatches again when no lost run turns up, and fails after the last backoff', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.dispatchStatuses = [500, 502, 503, 500];
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    for (const wait of DISPATCH_BACKOFF_MS) {
      advanceClock(wait);
      await runDurableObjectAlarm(pr.stub);
    }
    expect(github.dispatches).toHaveLength(4);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'failed', note: 'dispatch failed 4 times, last with 500' }]);
  });

  it('skips work and logs once when the installation lacks actions: write', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.refuseActionsWrite = true;
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toEqual([]);
    expect(logged(log, 'coordinator_lacks_actions_write')).toHaveLength(1);
    expect(await workRows(pr.stub)).toMatchObject([
      { status: 'skipped', note: 'installation lacks actions: write' },
      { status: 'skipped', note: 'not opted in: installation lacks actions: write' },
    ]);
  });

  it('reads the opt-in again and dispatches once more when the cached workflow file is gone', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    github.workflows = { 'manki.yml': DISPATCH_WORKFLOW_YAML };
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatchedWorkflows).toEqual(['manki-dispatch.yml', 'manki-dispatch.yml']);
    expect((await workRows(pr.stub)).at(-1)).toMatchObject({ status: 'queued', note: 'manki-dispatch.yml not found, queued again' });
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatchedWorkflows).toEqual(['manki-dispatch.yml', 'manki-dispatch.yml', 'manki.yml']);
    expect((await workRows(pr.stub)).at(-1)).toMatchObject({ status: 'running', workflow: 'manki.yml' });

    // A file that is still gone after the fresh read fails the item.
    const other = pullRequest();
    const otherGitHub = fakeGitHub(other.number);
    otherGitHub.workflows = { 'manki.yml': DISPATCH_WORKFLOW_YAML };
    otherGitHub.dispatchStatuses = [404, 404];
    await other.send('pull_request', other.push(SHA_1));
    await runDurableObjectAlarm(other.stub);
    await runDurableObjectAlarm(other.stub);
    expect(await workRows(other.stub)).toMatchObject([{ status: 'failed', note: 'dispatch refused with 404: {"message":"no"}' }]);
  });

  it('fails a refused dispatch and reads the opt-in again', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.dispatchStatuses = [422];
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'failed', note: 'dispatch refused with 422: {"message":"no"}' }]);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    expect(github.graphqlCalls).toBe(2);
  });

  it(`drops work over ${DISPATCHES_PER_HOUR} dispatches an hour`, async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    for (let i = 0; i <= DISPATCHES_PER_HOUR; i++) {
      await pr.send('issue_comment', pr.comment(`@manki explain ${i}`));
      await runDurableObjectAlarm(pr.stub);
      await pr.stub.runCompleted(key(`d-end-${i}`), 9000 + i, 'success');
    }
    expect(github.dispatches).toHaveLength(DISPATCHES_PER_HOUR);
    expect((await workRows(pr.stub)).at(-1)).toMatchObject({ status: 'dropped', note: `over ${DISPATCHES_PER_HOUR} dispatches in the last hour` });

    advanceClock(59 * MINUTE);
    await pr.send('issue_comment', pr.comment('@manki explain still capped'));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(DISPATCHES_PER_HOUR);

    advanceClock(MINUTE + 1);
    await pr.send('issue_comment', pr.comment('@manki explain after the hour'));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(DISPATCHES_PER_HOUR + 1);
  });

  it('counts the cap per lane', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    for (let i = 0; i < DISPATCHES_PER_HOUR; i++) {
      await pr.send('issue_comment', pr.comment(`@manki explain ${i}`));
      await runDurableObjectAlarm(pr.stub);
      await pr.stub.runCompleted(key(`d-end-${i}`), 9000 + i, 'success');
    }
    await pr.send('pull_request_review_comment', pr.reply('Fixed'));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(DISPATCHES_PER_HOUR + 1);
    expect((await workRows(pr.stub)).at(-1)).toMatchObject({ lane: 'state', status: 'running' });
  });

  it(`drops outsiders' work over ${UNTRUSTED_DISPATCHES_PER_HOUR} dispatches an hour without using up the cap of repository users`, async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    // The reviews show no association, as for a member with private membership whose lookup failed in the webhook.
    github.permissions = { alice: 'write' };
    for (let i = 0; i <= UNTRUSTED_DISPATCHES_PER_HOUR; i++) {
      await pr.send('pull_request_review', pr.outsiderReview(3000 + i));
      await runDurableObjectAlarm(pr.stub);
      await pr.stub.runCompleted(key(`d-end-${i}`), 9000 + i, 'success');
    }
    expect(github.dispatches).toHaveLength(UNTRUSTED_DISPATCHES_PER_HOUR);
    expect((await workRows(pr.stub)).at(-1)).toMatchObject({ status: 'dropped', note: `over ${UNTRUSTED_DISPATCHES_PER_HOUR} dispatches in the last hour` });

    for (let i = 0; i < DISPATCHES_PER_HOUR; i++) {
      await pr.send('pull_request_review', pr.review());
      await runDurableObjectAlarm(pr.stub);
      await pr.stub.runCompleted(key(`d-user-end-${i}`), 9000 + UNTRUSTED_DISPATCHES_PER_HOUR + i, 'success');
    }
    expect(github.dispatches).toHaveLength(UNTRUSTED_DISPATCHES_PER_HOUR + DISPATCHES_PER_HOUR);
  });

  it.each([
    ['a review', (pr: ReturnType<typeof pullRequest>) => pr.send('pull_request', pr.push(SHA_1)), 'pull_request'],
    ['a merge', (pr: ReturnType<typeof pullRequest>) => pr.send('pull_request', pr.close(true)), 'pull_request'],
  ])(`holds %s over ${DISPATCHES_PER_HOUR} dispatches an hour until the hour allows it`, async (_case, queue, event) => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    const start = Date.now();
    for (let i = 0; i < DISPATCHES_PER_HOUR; i++) {
      await pr.send('issue_comment', pr.comment(`@manki check ${i}`));
      await runDurableObjectAlarm(pr.stub);
      await pr.stub.runCompleted(key(`d-end-${i}`), 9000 + i, 'success');
    }
    advanceClock(10 * MINUTE);
    await queue(pr);
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(DISPATCHES_PER_HOUR);
    expect((await workRows(pr.stub)).at(-1)).toMatchObject({ status: 'queued', check_at: start + 60 * MINUTE });
    expect(logged(log, 'coordinator_held')).toHaveLength(1);
    expect(await runInDurableObject(pr.stub, (_instance, state) => state.storage.getAlarm())).toBe(start + 60 * MINUTE);

    advanceClock(49 * MINUTE);
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(DISPATCHES_PER_HOUR);
    expect(logged(log, 'coordinator_held')).toHaveLength(1);

    advanceClock(MINUTE);
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches.at(-1)?.inputs.event).toBe(event);
    expect((await workRows(pr.stub)).at(-1)).toMatchObject({ status: 'running' });
  });

  it('reuses a token until shortly before it expires', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    const actionsWrites = () => github.mints.filter((mint) => mint.permissions.actions === 'write').length;
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    await pr.stub.runCompleted(key('d-end-1'), 9000, 'success');
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(2);
    expect(actionsWrites()).toBe(1);

    // The fake GitHub's tokens expire an hour after the clock starts.
    await pr.stub.runCompleted(key('d-end-2'), 9001, 'success');
    advanceClock(55 * MINUTE);
    await pr.send('issue_comment', pr.comment('@manki forget tabs'));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(3);
    expect(actionsWrites()).toBe(2);
    expect(logged(log, 'token_minted')).toHaveLength(github.mints.length);
  });

  it.each<[string, Reply]>([
    ['a 429', 429],
    ['a 403 with retry-after', { status: 403, headers: { 'retry-after': '30' } }],
    ['a 403 with no rate limit left', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }],
    ['a 403 that names a secondary rate limit', SECONDARY_RATE_LIMIT],
  ])('retries a dispatch refused with %s', async (_case, reply) => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.dispatchStatuses = [reply];
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'dispatching', attempts: 1 }]);
    advanceClock(DISPATCH_BACKOFF_MS[0]);
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(2);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running', run_id: 9000 }]);
  });

  it('fails a dispatch refused with a plain 403', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.dispatchStatuses = [403];
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'failed', note: 'dispatch refused with 403: {"message":"no"}' }]);
  });

  it('never adopts a run another item holds', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    github.dispatchStatuses = [502];
    await pr.send('pull_request', pr.push(SHA_1), 'd-lost');
    await runDurableObjectAlarm(pr.stub);

    const title = `Manki pull_request.synchronize on #${pr.number} (d-lost)`;
    const listed = (id: number, minutes: number) =>
      ({ id, display_title: title, created_at: new Date(Date.now() + minutes * MINUTE).toISOString(), actor: { login: 'manki-review[bot]' } });
    github.listedRuns = [listed(9000, 0), listed(7005, 1)];
    advanceClock(DISPATCH_BACKOFF_MS[0]);
    await runDurableObjectAlarm(pr.stub);
    expect((await workRows(pr.stub)).map((row) => [row.kind, row.run_id])).toEqual([['comment', 9000], ['review', 7005]]);
  });

  it('fails a dispatch whose run never turns up within 10 minutes', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.dispatchStatuses = [204];
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running', run_id: null }]);
    advanceClock(RUN_LOOKUP_TIMEOUT_MS - MINUTE);
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running' }]);
    advanceClock(2 * MINUTE);
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'failed', note: 'no run found for the dispatch' }]);
  });

  it('backs off a failing poll instead of firing the alarm again at once', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.dispatchStatuses = [204];
    github.listRunsStatus = 502;
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    const alarmAt = () => runInDurableObject(pr.stub, (_instance, state) => state.storage.getAlarm());

    advanceClock(POLL_MS);
    await runDurableObjectAlarm(pr.stub);
    expect(logged(log, 'coordinator_lane_error')).toHaveLength(1);
    expect(await alarmAt()).toBe(Date.now() + POLL_MS);

    advanceClock(POLL_MS);
    await runDurableObjectAlarm(pr.stub);
    expect(await alarmAt()).toBe(Date.now() + 2 * POLL_MS);
  });

  it('caps the poll backoff at 16 minutes', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    github.runReadStatus = 500;
    const waits: number[] = [];
    for (let poll = 0; poll < 5; poll++) {
      const alarm = await runInDurableObject(pr.stub, (_instance, state) => state.storage.getAlarm());
      advanceClock(alarm! - Date.now());
      await runDurableObjectAlarm(pr.stub);
      waits.push(((await runInDurableObject(pr.stub, (_instance, state) => state.storage.getAlarm()))! - Date.now()) / MINUTE);
    }
    expect(waits).toEqual([2, 4, 8, 16, 16]);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running', errors: 5 }]);
  });

  it('cancels a run at the deadline whatever its polls return, and holds the lane until the cancel succeeds', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    github.runReadStatus = 500;
    github.cancelStatuses = [500];
    github.openChecks = [{ id: 70, head_sha: SHA_1 }];
    advanceClock(RUN_DEADLINE_MS - MINUTE);
    await runDurableObjectAlarm(pr.stub);
    expect(github.cancels).toEqual([]);
    advanceClock(2 * MINUTE);
    await runDurableObjectAlarm(pr.stub);
    expect(github.cancels).toEqual([9000]);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running' }, { status: 'queued' }]);
    advanceClock(4 * MINUTE);
    await runDurableObjectAlarm(pr.stub);
    expect(github.cancels).toEqual([9000, 9000]);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'timed_out', note: 'no end of the run seen in time, cancel requested' }, { status: 'running' }]);
    // A run other than a review has no progress comment or check to end.
    expect(github.checkEdits).toEqual([]);
  });

  it('ends a run past the deadline once it is seen completed', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    github.runs.set(9000, { status: 'completed', conclusion: 'success' });
    advanceClock(RUN_DEADLINE_MS + MINUTE);
    await runDurableObjectAlarm(pr.stub);
    expect(github.cancels).toEqual([]);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'done', conclusion: 'success' }]);
  });

  it('ends a run past the deadline without a cancel once the installation lacks actions: write', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    github.runs.set(9000, { status: 'in_progress', run_started_at: new Date().toISOString() });
    github.refuseActionsWrite = true;
    advanceClock(RUN_DEADLINE_MS + MINUTE);
    await runDurableObjectAlarm(pr.stub);
    expect(github.cancels).toEqual([]);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'timed_out', note: 'no end of the run seen in time, cannot cancel without actions: write' }]);
  });

  it('keeps the lane busy and retries a cancel that failed', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.cancelStatuses = [500];
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    advanceClock(QUEUED_RUN_TIMEOUT_MS + 1);
    await runDurableObjectAlarm(pr.stub);
    expect(logged(log, 'coordinator_cancel_failed')).toMatchObject([{ run_id: 9000, status: 500 }]);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running' }, { status: 'queued' }]);

    advanceClock(POLL_MS);
    await runDurableObjectAlarm(pr.stub);
    expect(github.cancels).toEqual([9000, 9000]);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running', run_id: 9001, requeues: 1 }, { status: 'queued' }]);
  });

  const TRANSIENT: Array<[string, Reply | 'network']> = [
    ['a 500', 500],
    ['a 502', 502],
    ['a 429', 429],
    ['a 403 with retry-after', { status: 403, headers: { 'retry-after': '30' } }],
    ['a 403 with no rate limit left', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }],
    ['a 403 that names a secondary rate limit', SECONDARY_RATE_LIMIT],
    ['a network error', 'network'],
  ];

  it.each(TRANSIENT)('retries the opt-in after %s from the token mint instead of caching it as not opted in', async (_case, reply) => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.mintFailures = [{ permission: 'contents', reply }];
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'queued', errors: 1 }]);
    expect(logged(log, 'coordinator_opt_in')).toEqual([]);
    advanceClock(backoff(0));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(1);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running' }]);
  });

  it.each(TRANSIENT)('retries the dispatch after %s from the actions: write mint', async (_case, reply) => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.mintFailures = [{ permission: 'actions', reply }];
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'queued', errors: 1 }]);
    expect(logged(log, 'coordinator_lacks_actions_write')).toEqual([]);
    advanceClock(backoff(0));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatches).toHaveLength(1);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running' }]);
  });

  it.each<[string, Reply]>([
    ['a plain 403', 403],
    ['a 404', 404],
    ['a 422', 422],
  ])('counts %s from the token mint as a refusal', async (_case, reply) => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.mintFailures = [{ permission: 'actions', reply }];
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'skipped', note: 'installation lacks actions: write' }]);

    const other = pullRequest();
    const otherGitHub = fakeGitHub(other.number);
    otherGitHub.mintFailures = [{ permission: 'contents', reply }];
    await other.send('issue_comment', other.comment('@manki explain'));
    await runDurableObjectAlarm(other.stub);
    expect(await workRows(other.stub)).toMatchObject([{ status: 'skipped', note: `not opted in: token mint refused with ${typeof reply === 'number' ? reply : reply.status}` }]);
  });

  it.each([
    ['manki.yml', { 'manki.yml': DISPATCH_WORKFLOW_YAML }],
    ['manki-dispatch.yml', { 'manki-dispatch.yml': DISPATCH_WORKFLOW_YAML }],
    ['manki.yml next to manki-dispatch.yml', { 'manki-dispatch.yml': DISPATCH_WORKFLOW_YAML, 'manki.yml': DISPATCH_WORKFLOW_YAML }],
  ])('dispatches the workflow the opt-in found, for %s', async (_case, workflows) => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.workflows = workflows;
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(github.dispatchedWorkflows).toEqual([Object.hasOwn(workflows, 'manki.yml') ? 'manki.yml' : 'manki-dispatch.yml']);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running' }]);
    const both = Object.keys(workflows).length > 1;
    expect(logged(log, 'coordinator_opt_in_warning')).toEqual(both ? [expect.objectContaining({ workflow: 'manki.yml', ignored: ['manki-dispatch.yml'] })] : []);
  });

  it('takes the owner, name and default branch from the repository id, never from the payload', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.repository = { ...github.repository, default_branch: 'trunk' };
    const forged = pr.push(SHA_1);
    forged.repository = { ...forged.repository, name: 'forged', owner: { login: 'mallory', id: OWNER_ID }, default_branch: 'attacker-branch' };
    await pr.send('pull_request', forged);
    await runDurableObjectAlarm(pr.stub);
    // The fake serves `manki-review/manki` only, so a call under the forged names would throw.
    expect(github.graphqlVariables).toEqual([{ owner: OWNER, name: REPO, expression: 'trunk:.github/workflows' }]);
    expect(github.dispatches.map((dispatch) => dispatch.ref)).toEqual(['trunk']);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running' }]);

    // A poll and a cancel use the same names.
    advanceClock(QUEUED_RUN_TIMEOUT_MS + 1);
    await runDurableObjectAlarm(pr.stub);
    expect(github.cancels).toEqual([9000]);
    expect(github.repositoryReads).toBe(2);
  });

  it('reads the repository again with the opt-in once the TTL runs out', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    await pr.stub.runCompleted(key('d-end'), 9000, 'success');
    advanceClock(OPT_IN_TTL_MS + 1);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    expect(github.repositoryReads).toBe(2);
    expect(github.dispatches).toHaveLength(2);
  });

  it('counts a repository GitHub does not show as not opted in, and retries one it fails to read', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    github.repositoryStatus = 404;
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'skipped', note: 'not opted in: repository not found' }]);

    const other = pullRequest();
    const otherGitHub = fakeGitHub(other.number);
    otherGitHub.repositoryStatus = 502;
    await other.send('issue_comment', other.comment('@manki explain'));
    await runDurableObjectAlarm(other.stub);
    expect(await workRows(other.stub)).toMatchObject([{ status: 'queued', errors: 1 }]);
    otherGitHub.repositoryStatus = 200;
    advanceClock(backoff(0));
    await runDurableObjectAlarm(other.stub);
    expect(await workRows(other.stub)).toMatchObject([{ status: 'running' }]);
  });

  it.each([
    ['the repository', { optedIn: true, reason: 'cached before the repository was read' }],
    ['the workflow', { optedIn: true, reason: 'cached before the workflow was kept', repository: { owner: OWNER, ownerId: OWNER_ID, repo: REPO, defaultBranch: 'main' } }],
  ])('reads the opt-in again when it was cached without %s', async (_case, cached) => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runInDurableObject(pr.stub, (_instance, state) => {
      state.storage.sql.exec(
        'INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)',
        'opt_in', JSON.stringify({ ...cached, expires: Date.now() + OPT_IN_TTL_MS }),
      );
    });
    await runDurableObjectAlarm(pr.stub);
    expect(github.repositoryReads).toBe(1);
    expect(github.dispatchedWorkflows).toEqual(['manki-dispatch.yml']);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running' }]);
  });

  it('keeps a running item while GitHub does not show its repository, and ends it at the deadline', async () => {
    const pr = pullRequest();
    const github = fakeGitHub(pr.number);
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await pr.send('issue_comment', pr.comment('@manki explain'));
    await runDurableObjectAlarm(pr.stub);
    github.repositoryStatus = 404;
    advanceClock(OPT_IN_TTL_MS + 1);
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'running' }, { status: 'queued' }]);

    // Once the repository shows again, the poll can cancel the run that never started.
    github.repositoryStatus = 200;
    advanceClock(QUEUED_RUN_TIMEOUT_MS);
    await runDurableObjectAlarm(pr.stub);
    expect(github.cancels).toEqual([9000]);
    expect(github.dispatches).toHaveLength(2);

    github.repositoryStatus = 404;
    advanceClock(RUN_DEADLINE_MS + 1);
    await runDurableObjectAlarm(pr.stub);
    expect(github.cancels).toEqual([9000]);
    expect(await workRows(pr.stub)).toMatchObject([
      { status: 'timed_out', note: 'the repository can no longer be read', run_id: 9001 },
      { status: 'skipped', note: 'not opted in: repository not found' },
    ]);
    expect(github.dispatches).toHaveLength(2);
  });

  it('does not dispatch for a repository that has not opted in', async () => {
    const pr = pullRequest();
    stubGitHub({ api: { 'POST /graphql': workflowsReply({ 'manki.yml': EVENT_WORKFLOW_YAML }) } });
    await pr.send('pull_request', pr.push(SHA_1));
    await runDurableObjectAlarm(pr.stub);
    expect(await workRows(pr.stub)).toMatchObject([{ status: 'skipped', note: 'not opted in: no Manki workflow runs on workflow_dispatch' }]);
  });
});
