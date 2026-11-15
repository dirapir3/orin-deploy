import type { DatabaseSync } from 'node:sqlite';
import { redactSecrets } from './memorySafety.js';

/**
 * Activity log (idea from n8n's Nod, Apache-2.0, https://github.com/n8n-io/nod): one row for every
 * sign-in Orin types from the Secure Vault, every saved card she types, every action that needed the
 * user's approval (and what they said), every authorization check that flagged an action, spending
 * check-ins and limits, and outside chat channels. Read-only for the user (Activity log page);
 * nothing in it is ever a password or a card number, and old rows are trimmed so it stays small.
 */

export type ActivityKind = 'sign_in' | 'card' | 'action' | 'policy' | 'spend' | 'channel';
export const ACTIVITY_KINDS: ActivityKind[] = ['sign_in', 'card', 'action', 'policy', 'spend', 'channel'];

export interface ActivityEntry {
  id: number;
  at: number;
  kind: ActivityKind;
  title: string;
  detail: string;
  outcome: string;
  taskId: string | null;
  tool: string | null;
}

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS activity_log (id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', outcome TEXT NOT NULL DEFAULT '', task_id TEXT, tool TEXT);",
  'CREATE INDEX IF NOT EXISTS activity_owner ON activity_log(owner, at);',
].join('\n');
const ready = new WeakSet<DatabaseSync>();
const MAX_ROWS = 2000;
const KEEP_MS = 180 * 86_400_000;

function ensure(db: DatabaseSync) {
  if (ready.has(db)) return;
  db.exec(SCHEMA);
  ready.add(db);
}

/** the account the log belongs to (all characters of one account share one log, like the vault) */
export const accountOf = (owner: string) => owner.split('#')[0]!;

const hideCards = (s: string) => s.replace(/\b(?:\d[ -]?){13,19}\b/g, '[card number hidden]');

let writes = 0;
export function logActivity(
  db: DatabaseSync,
  owner: string,
  e: { kind: ActivityKind; title: string; detail?: string; outcome?: string; taskId?: string | null; tool?: string | null },
): void {
  try {
    ensure(db);
    const acct = accountOf(owner);
    const clean = (s: string, n: number) => hideCards(redactSecrets(s)).slice(0, n);
    db.prepare('INSERT INTO activity_log (owner, at, kind, title, detail, outcome, task_id, tool) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      acct,
      Date.now(),
      e.kind,
      clean(e.title, 200),
      clean(e.detail ?? '', 1500),
      clean(e.outcome ?? '', 200),
      e.taskId ?? null,
      e.tool ?? null,
    );
    if (++writes % 50 === 0) trim(db, acct);
  } catch {
    /* the log never stops the work */
  }
}

function trim(db: DatabaseSync, acct: string) {
  db.prepare('DELETE FROM activity_log WHERE owner = ? AND at < ?').run(acct, Date.now() - KEEP_MS);
  db.prepare('DELETE FROM activity_log WHERE owner = ? AND id NOT IN (SELECT id FROM activity_log WHERE owner = ? ORDER BY id DESC LIMIT ?)').run(acct, acct, MAX_ROWS);
}

export function listActivity(db: DatabaseSync, owner: string, o: { kind?: string; before?: number; limit?: number } = {}): ActivityEntry[] {
  ensure(db);
  const limit = Math.min(200, Math.max(1, o.limit ?? 50));
  const args: (string | number)[] = [accountOf(owner)];
  let sql = 'SELECT * FROM activity_log WHERE owner = ?';
  if (o.kind && (ACTIVITY_KINDS as string[]).includes(o.kind)) {
    sql += ' AND kind = ?';
    args.push(o.kind);
  }
  if (o.before) {
    sql += ' AND id < ?';
    args.push(o.before);
  }
  sql += ' ORDER BY id DESC LIMIT ?';
  args.push(limit);
  return (db.prepare(sql).all(...args) as Record<string, unknown>[]).map((r) => ({
    id: Number(r.id),
    at: Number(r.at),
    kind: r.kind as ActivityKind,
    title: String(r.title),
    detail: String(r.detail ?? ''),
    outcome: String(r.outcome ?? ''),
    taskId: (r.task_id as string | null) ?? null,
    tool: (r.tool as string | null) ?? null,
  }));
}
