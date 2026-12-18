import type { Env } from './env';
import { getInstallation, githubApi, mintRepositoryToken } from './github';
import { failure, log } from './log';
import { verifyWorkflowRequest } from './oidc';

const REPORTER = 'manki-review/manki';
const REPORTER_ID = '1190216666';
const REF = 'refs/heads/main';
const WORKFLOW = `${REPORTER}/.github/workflows/review-stats.yml@${REF}`;
const TARGETS = new Map([[REPORTER, REPORTER_ID], ['manki-review/token-service', '1202459902']]);
const MAX_PRS = 40;

/** The weekly report has no PR coordinator. Its only read is a fixed set of public repositories' statistics. */
export async function handleWeeklyStats(request: Request, env: Env): Promise<Response> {
  const verified = await verifyWorkflowRequest(request, env);
  if (verified instanceof Response) return verified;
  const { claims, body: { target, prs } } = verified;
  const refuse = (error: string) => {
    log('weekly_stats_refused', { repository: claims.repository, run_id: claims.run_id, error });
    return Response.json({ error }, { status: 403 });
  };
  if (claims.repository !== REPORTER || claims.repository_id !== REPORTER_ID || claims.repository_owner_id !== '270828077'
    || claims.repository_visibility !== 'public' || claims.ref !== REF || claims.workflow_ref !== WORKFLOW
    || (claims.job_workflow_ref !== undefined && claims.job_workflow_ref !== WORKFLOW)
    || (claims.event_name !== 'schedule' && claims.event_name !== 'workflow_dispatch')) {
    return refuse('Only the weekly review statistics workflow on main may read this report');
  }

  if (typeof target !== 'string') return refuse('Unknown weekly statistics target');
  const id = TARGETS.get(target);
  if (!id) return refuse('Unknown weekly statistics target');
  if (!Array.isArray(prs) || prs.length > MAX_PRS || !prs.every(pr => Number.isSafeInteger(pr) && pr > 0)) {
    return Response.json({ error: `prs must be an array of at most ${MAX_PRS} positive integers` }, { status: 400 });
  }

  try {
    const [owner, repo] = target.split('/');
    const installation = await getInstallation(env, owner, repo);
    if (!installation) return refuse('App not installed on the target repository');
    // GitHub limits requests without a token per IP address, and Workers share theirs. The job never gets this token.
    const mint = await mintRepositoryToken(env, installation.id, Number(id), { metadata: 'read' }, { purpose: 'weekly_stats', repository: target });
    if (!mint.ok) throw new Error(`the token mint failed with ${mint.status}`);
    const response = await githubApi(mint.token, `/repositories/${id}`);
    if (!response.ok) throw new Error(`repository lookup failed with ${response.status}`);
    const metadata = await response.json() as { full_name?: string; visibility?: string };
    if (metadata.full_name !== target || metadata.visibility !== 'public') return refuse('Expected a public weekly statistics target');

    const { rows, stats } = await env.REPO_MEMORY.getByName(id).weeklyStats(prs);
    const records = rows.map(({ pr, row }) => {
      const record = JSON.parse(row);
      if (record.pr !== pr) throw new Error(`Fix-rate row does not match PR ${pr}`);
      return record;
    });
    log('weekly_stats_read', { target, run_id: claims.run_id, rows: rows.length });
    return Response.json({ rows: records, stats });
  } catch (error) {
    return failure(500, 'Weekly statistics read failed', { target, run_id: claims.run_id, detail: String(error) });
  }
}
