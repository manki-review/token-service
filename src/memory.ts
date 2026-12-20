import type { Env } from './env';
import { failure, log } from './log';
import { verifyWorkflowRequest } from './oidc';
import {
  type CitedLines, ENTRY_KINDS, ENTRY_SCOPES, ENTRY_STATUSES, type EntryKind, type EntryScope, type EntryStatus, type NewEntry, type Source, type Use,
} from './repo-memory';
import { dispatchedWorkflow } from './run-check';

const MEMORY_OPERATIONS = ['read', 'write', 'merge', 'move', 'retire', 'remove', 'use', 'fix-rate/append', 'fix-rate/read', 'stats'] as const;
export type MemoryOperation = typeof MEMORY_OPERATIONS[number];
/** The paths of the memory endpoints, with the operation as the first group. */
export const MEMORY_PATH = new RegExp(`^/memory/(${MEMORY_OPERATIONS.join('|')})$`);

const MAX_TEXT_LENGTH = 500;
const MAX_WORDS_LENGTH = 4000;
const MAX_PATTERN_LENGTH = 200;
const MAX_PATH_LENGTH = 500;
const MAX_CATEGORY_LENGTH = 100;
const MAX_URL_LENGTH = 500;
const MAX_LOGIN_LENGTH = 100;
const MAX_SOURCES = 20;
const MAX_PATHS = 5000;
const MAX_CHANGES = 100;
const MAX_ROW_BYTES = 16 * 1024;
const DEFAULT_ROWS = 100;
const MAX_ROWS = 1000;
const DEFAULT_STATS_DAYS = 7;
const MAX_STATS_DAYS = 90;
/** The hex hash of cited lines. The Action picks the algorithm. */
const HASH = /^[0-9a-f]{8,128}$/;
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

const encoder = new TextEncoder();
const bad = (error: string, status = 400) => Response.json({ error }, { status });
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const absent = (value: unknown) => value === undefined || value === null;

/** Whether `value` is a non-empty string of at most `max` characters on one line. */
function isLine(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max && !/[\r\n]/.test(value);
}

/** Returns the integer at `value` within 1 and `max`, `fallback` when it is missing, or null when it is out of range. */
function boundedCount(value: unknown, fallback: number, max: number): number | null {
  if (value === undefined) return fallback;
  return isCount(value) && value <= max ? value : null;
}

/** Returns the source of a memory, or why it is refused. */
function parseSource(value: unknown, name: string): Source | string {
  if (!isObject(value) || !isLine(value.url, MAX_URL_LENGTH) || !/^https:\/\/\S+$/.test(value.url) || !isLine(value.by, MAX_LOGIN_LENGTH)) {
    return `${name} must be { url, by } with an https url and the login of who decided`;
  }
  return { url: value.url, by: value.by };
}

/**
 * Returns the cited lines `start_line`, `end_line` and `hash` of `value`, null when it names none, or why they are
 * refused. `prefix` names where they are in the body.
 */
function parseLines(value: Record<string, unknown>, prefix: string): CitedLines | null | string {
  const { start_line: start, end_line: end, hash } = value;
  const cited = [start, end, hash].filter((field) => !absent(field)).length;
  if (cited === 0) return null;
  if (cited < 3) return `${prefix}start_line, ${prefix}end_line and ${prefix}hash go together`;
  if (!isCount(start) || !isCount(end) || end < start) return `${prefix}start_line and ${prefix}end_line must be lines with start_line at most end_line`;
  if (typeof hash !== 'string' || !HASH.test(hash)) return `${prefix}hash must be a lower case hex hash`;
  return { start_line: start, end_line: end, hash };
}

/** Returns the merge time `value` in milliseconds, null when it is missing, or why it is refused. */
function parseMergedAt(value: unknown): number | null | string {
  if (absent(value)) return null;
  const time = typeof value === 'string' && UTC_TIME.test(value) ? Date.parse(value) : NaN;
  return Number.isNaN(time) ? 'merged_at must be an ISO 8601 time in UTC' : time;
}

/** Returns the entry a run writes, or why it is refused. A decision on a blocker is never stored. */
function parseEntry(value: unknown): NewEntry | string {
  if (!isObject(value)) return 'entry must be an object';
  const { kind, text, words, scope, pattern, file, category, severity, sources } = value;
  if (!(ENTRY_KINDS as readonly unknown[]).includes(kind)) return `entry.kind must be one of ${ENTRY_KINDS.join(', ')}`;
  if (!isLine(text, MAX_TEXT_LENGTH)) return `entry.text must be one line of at most ${MAX_TEXT_LENGTH} characters`;
  if (words !== undefined && (typeof words !== 'string' || words.length > MAX_WORDS_LENGTH)) return `entry.words must be a string of at most ${MAX_WORDS_LENGTH} characters`;
  if (!(ENTRY_SCOPES as readonly unknown[]).includes(scope)) return `entry.scope must be one of ${ENTRY_SCOPES.join(', ')}`;
  const patterned = scope === 'glob' || scope === 'symbol';
  if (patterned ? !isLine(pattern, MAX_PATTERN_LENGTH) : !absent(pattern)) {
    return `entry.pattern must be one line of at most ${MAX_PATTERN_LENGTH} characters for a glob or symbol scope, and null otherwise`;
  }
  const filed = scope === 'lines' || scope === 'file';
  if (filed ? !isLine(file, MAX_PATH_LENGTH) : !absent(file) && !isLine(file, MAX_PATH_LENGTH)) {
    return `entry.file must be a path of at most ${MAX_PATH_LENGTH} characters, and is required for a lines or file scope`;
  }
  const lines = parseLines(value, 'entry.');
  if (typeof lines === 'string') return lines;
  if (lines === null ? scope === 'lines' : absent(file)) return 'entry.start_line, entry.end_line and entry.hash go together with entry.file, and a lines scope needs them';
  if (!absent(category) && !isLine(category, MAX_CATEGORY_LENGTH)) return `entry.category must be one line of at most ${MAX_CATEGORY_LENGTH} characters`;
  if (kind === 'decision' ? severity !== 'warning' && severity !== 'note' : !absent(severity)) {
    return 'entry.severity must be warning or note for a decision, and null for a fact';
  }
  if (!Array.isArray(sources) || sources.length === 0 || sources.length > MAX_SOURCES) return `entry.sources must hold 1 to ${MAX_SOURCES} sources`;
  const parsed: Source[] = [];
  for (const source of sources) {
    const checked = parseSource(source, 'each source');
    if (typeof checked === 'string') return checked;
    parsed.push(checked);
  }
  return {
    kind: kind as EntryKind,
    text: text as string,
    words: (words as string | undefined) ?? '',
    scope: scope as EntryScope,
    pattern: patterned ? pattern as string : null,
    file: (file as string | null | undefined) ?? null,
    start_line: lines?.start_line ?? null,
    end_line: lines?.end_line ?? null,
    hash: lines?.hash ?? null,
    category: (category as string | null | undefined) ?? null,
    severity: kind === 'decision' ? severity as 'warning' | 'note' : null,
    sources: parsed,
  };
}

/** Returns the counter changes of a `use`, or why they are refused. */
function parseUses(value: unknown): Use[] | string {
  const refused = `changes must hold 1 to ${MAX_CHANGES} changes of { id, hit, score } that count a hit or move the score by 1`;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CHANGES) return refused;
  const uses: Use[] = [];
  for (const change of value) {
    if (!isObject(change) || !isCount(change.id)) return refused;
    const hit = change.hit ?? false;
    const score = change.score ?? 0;
    if (typeof hit !== 'boolean' || (score !== -1 && score !== 0 && score !== 1) || (!hit && score === 0)) return refused;
    uses.push({ id: change.id, hit, score });
  }
  return uses;
}

/**
 * Serves the `/memory/*` endpoints for the dispatched Manki run of a public repository. Each repository's memory is
 * the `RepoMemory` object named by the OIDC `repository_id` claim, never by the body, so a run reaches only its own.
 */
export async function handleMemory(request: Request, env: Env, operation: MemoryOperation): Promise<Response> {
  const verified = await verifyWorkflowRequest(request, env);
  if (verified instanceof Response) return verified;
  const { claims, body } = verified;
  if (!isCount(body.pr)) return bad('pr must be a positive integer');

  const audit = { repository: claims.repository, pr: body.pr, run_id: claims.run_id, operation };
  const refuse = (error: string, reason: string) => {
    log('memory_refused', { ...audit, reason });
    return bad(`${error}: ${reason}`, 403);
  };
  // The service's operator keeps what the store holds, so a private repository's code must never reach it.
  if (claims.repository_visibility !== 'public') {
    return refuse('Only a public repository may use memory', `repository visibility is ${claims.repository_visibility ?? 'missing'}`);
  }
  const workflow = dispatchedWorkflow(claims);
  const refused = typeof workflow === 'string'
    ? workflow
    : await env.PR_COORDINATOR.getByName(`${claims.repository_id}:${body.pr}`).refuseRun(Number(claims.run_id), null, workflow.file, workflow.ref);
  if (refused !== null) return refuse('Only the run Manki dispatched may use memory', refused);

  const memory = env.REPO_MEMORY.getByName(claims.repository_id);
  const changed = (fields: Record<string, unknown>) => log(`memory_${operation.replace(/\W/g, '_')}`, { ...audit, ...fields });
  const missing = (id: number) => bad(`there is no entry ${id}`, 404);
  try {
    switch (operation) {
      case 'read': {
        const { paths } = body;
        const status = body.status ?? 'active';
        if (paths !== undefined && (!Array.isArray(paths) || paths.length > MAX_PATHS || !paths.every((path) => isLine(path, MAX_PATH_LENGTH)))) {
          return bad(`paths must hold at most ${MAX_PATHS} paths of at most ${MAX_PATH_LENGTH} characters`);
        }
        if (status !== 'all' && !(ENTRY_STATUSES as readonly unknown[]).includes(status)) return bad(`status must be one of ${ENTRY_STATUSES.join(', ')}, all`);
        return Response.json({ entries: await memory.entries((paths as string[] | undefined) ?? null, status as EntryStatus | 'all') });
      }
      case 'write': {
        const entry = parseEntry(body.entry);
        if (typeof entry === 'string') return bad(entry);
        const written = await memory.write(entry);
        changed({ id: written.id, kind: written.kind });
        return Response.json({ entry: written });
      }
      case 'merge': {
        const { id } = body;
        if (!isCount(id)) return bad('id must be a positive integer');
        const source = parseSource(body.source, 'source');
        if (typeof source === 'string') return bad(source);
        if (!absent(body.text) && !isLine(body.text, MAX_TEXT_LENGTH)) return bad(`text must be one line of at most ${MAX_TEXT_LENGTH} characters`);
        const merged = await memory.merge(id, source, (body.text as string | null | undefined) ?? null);
        if (merged === 'missing') return missing(id);
        if (merged === 'retired') return bad(`entry ${id} is retired`, 409);
        changed({ id });
        return Response.json({ entry: merged });
      }
      case 'move': {
        const { id, file, scope } = body;
        if (!isCount(id)) return bad('id must be a positive integer');
        if (!isLine(file, MAX_PATH_LENGTH)) return bad(`file must be a path of at most ${MAX_PATH_LENGTH} characters`);
        const lines = parseLines(body, '');
        if (typeof lines === 'string') return bad(lines);
        if (!absent(scope) && !(ENTRY_SCOPES as readonly unknown[]).includes(scope)) return bad(`scope must be one of ${ENTRY_SCOPES.join(', ')}`);
        const mergedAt = parseMergedAt(body.merged_at);
        if (typeof mergedAt === 'string') return bad(mergedAt);
        const moved = await memory.move(id, file, lines, (scope as EntryScope | null | undefined) ?? null, mergedAt);
        switch (moved) {
          case 'missing': return missing(id);
          case 'retired': return bad(`entry ${id} is retired`, 409);
          case 'scope': return bad(`a move keeps the scope of entry ${id}`, 409);
          case 'no_file': return bad(`entry ${id} cites no file to move`, 409);
          case 'lines': return bad(`entry ${id} needs start_line, end_line and hash exactly when it cites lines`, 409);
        }
        const kept = mergedAt !== null && Date.parse(moved.checked_merge_at!) !== mergedAt;
        changed({ id, ...(kept && { kept }) });
        return Response.json({ entry: moved });
      }
      case 'retire': {
        const { id } = body;
        if (!isCount(id)) return bad('id must be a positive integer');
        const retired = await memory.retire(id);
        if (retired === null) return missing(id);
        changed({ id });
        return Response.json({ entry: retired });
      }
      case 'remove': {
        const { id } = body;
        if (!isCount(id)) return bad('id must be a positive integer');
        const mergedAt = parseMergedAt(body.merged_at);
        if (typeof mergedAt === 'string') return bad(mergedAt);
        const removed = await memory.remove(id, mergedAt);
        if (removed === false) return missing(id);
        if (removed !== true) {
          changed({ id, kept: true });
          return Response.json({ entry: removed });
        }
        changed({ id });
        return Response.json({ id });
      }
      case 'use': {
        const uses = parseUses(body.changes);
        if (typeof uses === 'string') return bad(uses);
        const result = await memory.use(uses);
        changed({ changes: uses.length, removed: result.removed.length, missing: result.missing.length });
        return Response.json(result);
      }
      case 'fix-rate/append': {
        if (!isObject(body.row)) return bad('row must be a JSON object');
        const row = JSON.stringify(body.row);
        if (encoder.encode(row).byteLength > MAX_ROW_BYTES) return bad(`row is over ${MAX_ROW_BYTES} bytes`, 413);
        const replaced = await memory.appendFixRate(body.pr, row);
        changed({ replaced });
        return Response.json({ replaced });
      }
      case 'fix-rate/read': {
        const limit = boundedCount(body.limit, DEFAULT_ROWS, MAX_ROWS);
        if (limit === null) return bad(`limit must be an integer from 1 to ${MAX_ROWS}`);
        // The rows are stored as JSON text, so the reply is joined without parsing them.
        const rows = await memory.fixRate(limit);
        return new Response(`{"rows":[${rows.join(',')}]}`, { headers: { 'Content-Type': 'application/json' } });
      }
      case 'stats': {
        const days = boundedCount(body.days, DEFAULT_STATS_DAYS, MAX_STATS_DAYS);
        if (days === null) return bad(`days must be an integer from 1 to ${MAX_STATS_DAYS}`);
        return Response.json(await memory.stats(days));
      }
    }
  } catch (error) {
    return failure(500, `Memory ${operation} failed`, { ...audit, detail: String(error) });
  }
}
