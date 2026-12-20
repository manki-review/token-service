import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';
import { log } from './log';

const DAY = 24 * 60 * 60_000;
/** A fact neither used nor written for this long is retired. Decisions have no time expiry, their lines changing ends them. */
export const FACT_EXPIRY_MS = 90 * DAY;
/** A retired entry is removed this long after it was retired. */
export const RETIRED_PURGE_MS = 30 * DAY;
/** How long the daily activity counts of the statistics are kept. */
export const ACTIVITY_RETENTION_MS = 90 * DAY;
/** The most active entries of each kind. Past it, the entries unused the longest are retired. */
export const ENTRY_CAPS: Readonly<Record<EntryKind, number>> = { decision: 200, fact: 300 };
/** The score of a new entry. An entry whose score falls to 0 is removed. */
export const START_SCORE = 2;

export const ENTRY_KINDS = ['decision', 'fact'] as const;
export type EntryKind = typeof ENTRY_KINDS[number];
export const ENTRY_SCOPES = ['lines', 'file', 'glob', 'symbol', 'repo'] as const;
export type EntryScope = typeof ENTRY_SCOPES[number];
export const ENTRY_STATUSES = ['active', 'retired'] as const;
export type EntryStatus = typeof ENTRY_STATUSES[number];
/** The scopes whose entries a read returns whatever paths it names, since the Action matches them itself. */
const UNFILTERED_SCOPES: ReadonlySet<EntryScope> = new Set(['glob', 'symbol', 'repo']);

/** Where a memory comes from: the thread or comment, and the login of the person who decided. */
export interface Source {
  url: string;
  by: string;
}

/** An entry as a run writes it. The store sets the id, the counters, the times and the status. */
export interface NewEntry {
  kind: EntryKind;
  /** One short sentence. */
  text: string;
  /** The maintainer's own words, empty when none. */
  words: string;
  scope: EntryScope;
  /** The path glob of a `glob` scope or the symbol of a `symbol` scope. Null for the other scopes. */
  pattern: string | null;
  file: string | null;
  start_line: number | null;
  end_line: number | null;
  /** The hash of the cited lines and a few around them, which the Action computes. */
  hash: string | null;
  category: string | null;
  /** The severity of the finding a decision covers. Null for a fact. */
  severity: 'warning' | 'note' | null;
  sources: Source[];
}

export interface Entry extends NewEntry {
  id: number;
  score: number;
  hits: number;
  last_hit: string | null;
  created_at: string;
  status: EntryStatus;
  retired_at: string | null;
  /** The `merged_at` of the newest merge the entry was checked against, null before the first check. */
  checked_merge_at: string | null;
}

/** The lines an entry cites, with their hash. */
export interface CitedLines {
  start_line: number;
  end_line: number;
  hash: string;
}

/** Why a move is refused: no such entry, a retired one, another scope, no file to move, or lines that do not match the entry's. */
export type MoveRefusal = 'missing' | 'retired' | 'scope' | 'no_file' | 'lines';

/** A change of an entry's counters: a use counts a hit, and the outcome moves the score by one. */
export interface Use {
  id: number;
  hit: boolean;
  score: -1 | 0 | 1;
}

/** What an action did in the statistics, by entry kind. */
type Activity = 'written' | 'merged' | 'moved' | 'retired' | 'removed' | 'used' | 'expired' | 'capped' | 'purged';

export interface MemoryStats {
  since: string;
  entries: Record<EntryKind, Record<EntryStatus, number>>;
  fix_rate_rows: number;
  activity: Partial<Record<Activity, Partial<Record<EntryKind, number>>>>;
}

interface EntryRow extends Record<string, SqlStorageValue> {
  id: number;
  kind: EntryKind;
  text: string;
  words: string;
  scope: EntryScope;
  pattern: string | null;
  file: string | null;
  start_line: number | null;
  end_line: number | null;
  hash: string | null;
  category: string | null;
  severity: 'warning' | 'note' | null;
  sources: string;
  score: number;
  hits: number;
  last_hit: number | null;
  created_at: number;
  status: EntryStatus;
  retired_at: number | null;
  checked_merge_at: number | null;
}

const iso = (time: number | null) => time === null ? null : new Date(time).toISOString();

function toEntry(row: EntryRow): Entry {
  return {
    ...row,
    sources: JSON.parse(row.sources) as Source[],
    last_hit: iso(row.last_hit),
    created_at: new Date(row.created_at).toISOString(),
    retired_at: iso(row.retired_at),
    checked_merge_at: iso(row.checked_merge_at),
  };
}

/** The most sources an entry keeps. A merge past it drops the oldest. */
const MAX_SOURCES = 20;
/** The time an entry was last used, or written when it never was. */
const LAST_USE = 'COALESCE(last_hit, created_at)';
/** The fields that say where an entry points. */
const PLACE = ['file', 'start_line', 'end_line', 'hash'] as const;

/** Whether `row` was checked against a newer merge than the one at `mergedAt`. */
const checkedLater = (row: EntryRow, mergedAt: number | null) => mergedAt !== null && row.checked_merge_at !== null && row.checked_merge_at > mergedAt;

/**
 * Holds the review memory of one repository, named by its repository id: the memory entries and the fix-rate rows.
 * Each call runs its SQL without awaiting in between, so the writes of parallel runs never interleave. Ranking and
 * selection run in the Action, so a read only filters by path and status.
 */
export class RepoMemory extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      words TEXT NOT NULL,
      scope TEXT NOT NULL,
      pattern TEXT,
      file TEXT,
      start_line INTEGER,
      end_line INTEGER,
      hash TEXT,
      category TEXT,
      severity TEXT,
      sources TEXT NOT NULL,
      score INTEGER NOT NULL,
      hits INTEGER NOT NULL,
      last_hit INTEGER,
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      retired_at INTEGER
    )`);
    const columns = this.sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('entries')`).toArray();
    if (!columns.some((column) => column.name === 'checked_merge_at')) this.sql.exec('ALTER TABLE entries ADD COLUMN checked_merge_at INTEGER');
    // One row per merged PR, so a run that records its PR again replaces the row instead of adding a second.
    this.sql.exec('CREATE TABLE IF NOT EXISTS fix_rate (pr INTEGER PRIMARY KEY, row TEXT NOT NULL, recorded_at INTEGER NOT NULL)');
    // `day` counts whole days since the epoch.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS activity (
      day INTEGER NOT NULL,
      action TEXT NOT NULL,
      kind TEXT NOT NULL,
      n INTEGER NOT NULL,
      PRIMARY KEY (day, action, kind)
    )`);
  }

  /**
   * Returns the entries with `status`, or all of them for `all`. With `paths`, only the entries whose `file` is one of
   * them, and every entry of a `glob`, `symbol` or `repo` scope.
   */
  entries(paths: string[] | null, status: EntryStatus | 'all'): Entry[] {
    const rows = status === 'all'
      ? this.sql.exec<EntryRow>('SELECT * FROM entries ORDER BY id').toArray()
      : this.sql.exec<EntryRow>('SELECT * FROM entries WHERE status = ? ORDER BY id', status).toArray();
    const wanted = paths && new Set(paths);
    return rows.filter((row) => !wanted || UNFILTERED_SCOPES.has(row.scope) || (row.file !== null && wanted.has(row.file))).map(toEntry);
  }

  /** Stores a new active entry and retires the entries of its kind past the cap. */
  async write(entry: NewEntry): Promise<Entry> {
    const now = Date.now();
    const row = this.ctx.storage.transactionSync(() => {
      const written = this.sql.exec<EntryRow>(
        `INSERT INTO entries (kind, text, words, scope, pattern, file, start_line, end_line, hash, category, severity, sources, score, hits, created_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'active') RETURNING *`,
        entry.kind, entry.text, entry.words, entry.scope, entry.pattern, entry.file, entry.start_line, entry.end_line, entry.hash,
        entry.category, entry.severity, JSON.stringify(entry.sources), START_SCORE, now,
      ).one();
      this.count('written', entry.kind, 1, now);
      this.cap(entry.kind, now);
      return written;
    });
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + DAY);
    return toEntry(row);
  }

  /**
   * Merges the same memory into active entry `id`: the score rises by one, `source` is added and `text`, when given,
   * replaces the sentence. The memory came back, so `last_hit` renews the entry like a use. Returns why it cannot when
   * the entry is missing or retired.
   */
  merge(id: number, source: Source, text: string | null): Entry | 'missing' | 'retired' {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const row = this.find(id);
      if (!row) return 'missing';
      if (row.status !== 'active') return 'retired';
      const sources = (JSON.parse(row.sources) as Source[]).filter((known) => known.url !== source.url || known.by !== source.by);
      const merged = this.sql.exec<EntryRow>(
        'UPDATE entries SET score = score + 1, sources = ?, text = ?, last_hit = ? WHERE id = ? RETURNING *',
        JSON.stringify([...sources, source].slice(-MAX_SOURCES)), text ?? row.text, now, id,
      ).one();
      this.count('merged', row.kind, 1, now);
      return toEntry(merged);
    });
  }

  /**
   * Moves active entry `id` to `file`, with new `lines` when it cites lines. The id, scope, score, hits and sources stay.
   * An entry with cited lines needs new ones, and one without gets none. `scope`, when given, must be the entry's own.
   * `mergedAt`, when given, is the time of the merge the place was read at. It is stored with the place, and an entry
   * checked against a newer merge is returned unchanged.
   */
  move(id: number, file: string, lines: CitedLines | null, scope: EntryScope | null, mergedAt: number | null): Entry | MoveRefusal {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const row = this.find(id);
      if (!row) return 'missing';
      if (row.status !== 'active') return 'retired';
      if (scope !== null && scope !== row.scope) return 'scope';
      if (row.file === null) return 'no_file';
      if ((row.hash !== null) !== (lines !== null)) return 'lines';
      if (checkedLater(row, mergedAt)) return toEntry(row);
      const moved = this.sql.exec<EntryRow>(
        'UPDATE entries SET file = ?, start_line = ?, end_line = ?, hash = ?, checked_merge_at = COALESCE(?, checked_merge_at) WHERE id = ? RETURNING *',
        file, lines?.start_line ?? null, lines?.end_line ?? null, lines?.hash ?? null, mergedAt, id,
      ).one();
      if (PLACE.some((field) => moved[field] !== row[field])) this.count('moved', row.kind, 1, now);
      return toEntry(moved);
    });
  }

  /** Retires entry `id`. An entry retired already keeps its time. Null when there is no such entry. */
  retire(id: number): Entry | null {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const row = this.find(id);
      if (!row) return null;
      if (row.status === 'retired') return toEntry(row);
      this.count('retired', row.kind, 1, now);
      return toEntry(this.sql.exec<EntryRow>(`UPDATE entries SET status = 'retired', retired_at = ? WHERE id = ? RETURNING *`, now, id).one());
    });
  }

  /**
   * Removes entry `id`. False when there is no such entry. `mergedAt`, when given, is the time of the merge that lost
   * the entry's place. An entry checked against a newer merge stays and is returned.
   */
  remove(id: number, mergedAt: number | null): Entry | boolean {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const row = this.find(id);
      if (!row) return false;
      if (checkedLater(row, mergedAt)) return toEntry(row);
      this.sql.exec('DELETE FROM entries WHERE id = ?', id);
      this.count('removed', row.kind, 1, now);
      return true;
    });
  }

  /**
   * Applies `changes` in one write. A hit counts a use and its time, the score moves by one, and an entry whose score
   * falls to 0 is removed.
   */
  use(changes: Use[]): { updated: number[]; removed: number[]; missing: number[] } {
    const now = Date.now();
    const result = { updated: [] as number[], removed: [] as number[], missing: [] as number[] };
    this.ctx.storage.transactionSync(() => {
      for (const change of changes) {
        const row = this.find(change.id);
        if (!row) {
          result.missing.push(change.id);
          continue;
        }
        if (change.hit) this.count('used', row.kind, 1, now);
        if (row.score + change.score <= 0) {
          this.sql.exec('DELETE FROM entries WHERE id = ?', change.id);
          this.count('removed', row.kind, 1, now);
          result.removed.push(change.id);
          continue;
        }
        this.sql.exec(
          'UPDATE entries SET score = score + ?, hits = hits + ?, last_hit = ? WHERE id = ?',
          change.score, Number(change.hit), change.hit ? now : row.last_hit, change.id,
        );
        result.updated.push(change.id);
      }
    });
    return result;
  }

  /** Records the fix-rate row of merged PR `pr`. Returns whether it replaced an earlier row of that PR. */
  appendFixRate(pr: number, row: string): boolean {
    return this.ctx.storage.transactionSync(() => {
      const replaced = this.sql.exec('SELECT 1 FROM fix_rate WHERE pr = ?', pr).toArray().length > 0;
      this.sql.exec('INSERT OR REPLACE INTO fix_rate (pr, row, recorded_at) VALUES (?, ?, ?)', pr, row, Date.now());
      return replaced;
    });
  }

  /** Returns the JSON text of the newest `limit` fix-rate rows, newest first. */
  fixRate(limit: number): string[] {
    return this.sql.exec<{ row: string }>('SELECT row FROM fix_rate ORDER BY recorded_at DESC, pr DESC LIMIT ?', limit).toArray().map((row) => row.row);
  }

  /** Read exactly the report's PRs, even when retries have changed the order of the newest rows. */
  weeklyStats(prs: number[]): { rows: { pr: number; row: string }[]; stats: MemoryStats } {
    const rows = this.sql.exec<{ pr: number; row: string }>(
      'SELECT pr, row FROM fix_rate WHERE pr IN (SELECT value FROM json_each(?))', JSON.stringify(prs),
    ).toArray();
    return { rows, stats: this.stats(7) };
  }

  /** Returns the entries stored by kind and status, the fix-rate rows, and what happened to entries in the last `days` days. */
  stats(days: number): MemoryStats {
    const now = Date.now();
    const first = Math.floor(now / DAY) - days + 1;
    const entries = { decision: { active: 0, retired: 0 }, fact: { active: 0, retired: 0 } };
    for (const row of this.sql.exec<{ kind: EntryKind; status: EntryStatus; n: number }>('SELECT kind, status, COUNT(*) AS n FROM entries GROUP BY kind, status')) {
      entries[row.kind][row.status] = row.n;
    }
    const activity: MemoryStats['activity'] = {};
    const counted = this.sql.exec<{ action: Activity; kind: EntryKind; n: number }>(
      'SELECT action, kind, SUM(n) AS n FROM activity WHERE day >= ? GROUP BY action, kind', first,
    );
    for (const row of counted) activity[row.action] = { ...activity[row.action], [row.kind]: row.n };
    const rows = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM fix_rate').one().n;
    return { since: new Date(first * DAY).toISOString(), entries, fix_rate_rows: rows, activity };
  }

  /**
   * Runs daily while the object holds entries or activity counts. It retires the facts unused for `FACT_EXPIRY_MS` and
   * the entries past the caps, and removes the entries retired for `RETIRED_PURGE_MS` and the old activity counts.
   */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const removed = this.ctx.storage.transactionSync(() => {
      const expired = this.sql.exec<{ kind: EntryKind }>(
        `UPDATE entries SET status = 'retired', retired_at = ? WHERE status = 'active' AND kind = 'fact' AND ${LAST_USE} < ? RETURNING kind`,
        now, now - FACT_EXPIRY_MS,
      ).toArray().length;
      this.count('expired', 'fact', expired, now);
      const capped = ENTRY_KINDS.reduce((sum, kind) => sum + this.cap(kind, now), 0);
      let purged = 0;
      for (const row of this.sql.exec<{ kind: EntryKind }>(`DELETE FROM entries WHERE status = 'retired' AND retired_at < ? RETURNING kind`, now - RETIRED_PURGE_MS).toArray()) {
        this.count('purged', row.kind, 1, now);
        purged++;
      }
      this.sql.exec('DELETE FROM activity WHERE day < ?', Math.floor((now - ACTIVITY_RETENTION_MS) / DAY));
      return { expired, capped, purged };
    });
    if (removed.expired + removed.capped + removed.purged > 0) log('memory_cleanup', { repository_id: this.ctx.id.name, ...removed });
    const holds = this.sql.exec('SELECT 1 FROM entries UNION ALL SELECT 1 FROM activity LIMIT 1').toArray().length > 0;
    if (holds) await this.ctx.storage.setAlarm(now + DAY);
  }

  private find(id: number): EntryRow | undefined {
    return this.sql.exec<EntryRow>('SELECT * FROM entries WHERE id = ?', id).toArray()[0];
  }

  /** Retires the active entries of `kind` past its cap, unused the longest first. Returns how many. */
  private cap(kind: EntryKind, now: number): number {
    const over = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM entries WHERE status = 'active' AND kind = ?`, kind).one().n - ENTRY_CAPS[kind];
    if (over <= 0) return 0;
    this.sql.exec(
      `UPDATE entries SET status = 'retired', retired_at = ? WHERE id IN (
         SELECT id FROM entries WHERE status = 'active' AND kind = ? ORDER BY ${LAST_USE}, id LIMIT ?
       )`,
      now, kind, over,
    );
    this.count('capped', kind, over, now);
    return over;
  }

  /** Adds `n` to the count of `action` on entries of `kind` for the day of `now`. */
  private count(action: Activity, kind: EntryKind, n: number, now: number): void {
    if (n <= 0) return;
    this.sql.exec(
      'INSERT INTO activity (day, action, kind, n) VALUES (?, ?, ?, ?) ON CONFLICT (day, action, kind) DO UPDATE SET n = n + excluded.n',
      Math.floor(now / DAY), action, kind, n,
    );
  }
}
