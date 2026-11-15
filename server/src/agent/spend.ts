import type { DatabaseSync } from 'node:sqlite';
import { accountOf, logActivity } from './activityLog.js';
import { getSetting, setSetting } from './sandbox/connections.js';
import type { AgentStore } from './store.js';
import { computeNextRun } from './tools/tasks.js';
import type { ToolContext } from './tools/types.js';

/**
 * Spending (idea from n8n's Nod, Apache-2.0, https://github.com/n8n-io/nod): every model call's tokens
 * are counted per run (a background task, or a chat on one day), priced with the user's own rates,
 * and shown as a receipt per run, a monthly total, and an estimate per schedule. A monthly limit
 * stops new paid work once it is reached, and a background task that costs more than the check-in
 * amount asks the user once whether to keep going.
 *
 * Orin runs on free tiers by default, so every model costs $0 until the user enters a price for the
 * models their own paid key uses (Spending page). Token counts are always shown.
 */

export interface Rate {
  /** matched against the model name, case-insensitive substring ("gpt-4o", "claude", "*" for all) */
  pattern: string;
  inPer1M: number;
  outPer1M: number;
}
export interface SpendSettings {
  monthlyLimitUsd: number | null;
  checkInUsd: number | null;
  rates: Rate[];
}
const DEFAULTS: SpendSettings = { monthlyLimitUsd: null, checkInUsd: null, rates: [] };
const KEY = 'spending';

export function getSpendSettings(store: AgentStore, owner: string): SpendSettings {
  const s = getSetting<SpendSettings>(store, accountOf(owner), KEY, DEFAULTS);
  return { monthlyLimitUsd: num(s.monthlyLimitUsd), checkInUsd: num(s.checkInUsd), rates: Array.isArray(s.rates) ? s.rates.slice(0, 20) : [] };
}
function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}
export function setSpendSettings(store: AgentStore, owner: string, p: Partial<SpendSettings>): SpendSettings {
  const cur = getSpendSettings(store, owner);
  const rates = p.rates
    ? p.rates
        .filter((r) => r && typeof r.pattern === 'string' && r.pattern.trim())
        .slice(0, 20)
        .map((r) => ({ pattern: r.pattern.trim().slice(0, 80), inPer1M: Math.max(0, Number(r.inPer1M) || 0), outPer1M: Math.max(0, Number(r.outPer1M) || 0) }))
    : cur.rates;
  const next: SpendSettings = {
    monthlyLimitUsd: p.monthlyLimitUsd === undefined ? cur.monthlyLimitUsd : num(p.monthlyLimitUsd),
    checkInUsd: p.checkInUsd === undefined ? cur.checkInUsd : num(p.checkInUsd),
    rates,
  };
  setSetting(store, accountOf(owner), KEY, next);
  return next;
}

export function rateFor(rates: Rate[], model: string): Rate | null {
  const m = model.toLowerCase();
  let best: Rate | null = null;
  for (const r of rates) {
    const p = r.pattern.toLowerCase();
    if (p === '*' ? !best : m.includes(p) && (!best || best.pattern === '*' || p.length > best.pattern.length)) best = r;
  }
  return best;
}
export const costOf = (r: Rate | null, inTok: number, outTok: number) => (r ? (inTok * r.inPer1M + outTok * r.outPer1M) / 1_000_000 : 0);

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS spend_usage (owner TEXT NOT NULL, month TEXT NOT NULL, run_key TEXT NOT NULL, model TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0, task_id TEXT, schedule_id TEXT, title TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (owner, month, run_key, model));',
  'CREATE INDEX IF NOT EXISTS spend_owner ON spend_usage(owner, month);',
].join('\n');
const ready = new WeakSet<DatabaseSync>();
function ensure(db: DatabaseSync) {
  if (ready.has(db)) return;
  db.exec(SCHEMA);
  ready.add(db);
}
export const monthOf = (t = Date.now()) => new Date(t).toISOString().slice(0, 7);

function runKeyOf(ctx: ToolContext): string {
  if (ctx.taskId) return `task:${ctx.taskId}`;
  return `${ctx.mode}:${ctx.conversationId ?? 'chat'}:${new Date().toISOString().slice(0, 10)}`;
}

const taskInfo = new Map<string, { scheduleId: string | null; title: string }>();

/** Counts one model call's tokens for this run. Never throws. */
export function noteUsage(ctx: ToolContext, model: string, inputTokens: number, outputTokens: number): void {
  try {
    if (!(inputTokens > 0 || outputTokens > 0)) return;
    const store = ctx.services.store;
    const db = store.db;
    ensure(db);
    const s = getSpendSettings(store, ctx.owner);
    const cost = costOf(rateFor(s.rates, model), inputTokens, outputTokens);
    let info = ctx.taskId ? taskInfo.get(ctx.taskId) : undefined;
    if (ctx.taskId && !info) {
      const t = store.getTaskById(ctx.taskId);
      info = { scheduleId: t?.scheduleId ?? null, title: t?.title ?? 'Task' };
      if (taskInfo.size > 500) taskInfo.clear();
      taskInfo.set(ctx.taskId, info);
    }
    const title = info?.title ?? (ctx.mode === 'voice' ? 'Call' : 'Chat');
    db.prepare(
      `INSERT INTO spend_usage (owner, month, run_key, model, input_tokens, output_tokens, cost, task_id, schedule_id, title, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner, month, run_key, model) DO UPDATE SET input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens, cost = cost + excluded.cost, updated_at = excluded.updated_at`,
    ).run(accountOf(ctx.owner), monthOf(), runKeyOf(ctx), model.slice(0, 120), Math.round(inputTokens), Math.round(outputTokens), cost, ctx.taskId ?? null, info?.scheduleId ?? null, title.slice(0, 120), Date.now());
  } catch {
    /* counting never stops the work */
  }
}

export interface Receipt {
  runKey: string;
  title: string;
  taskId: string | null;
  scheduleId: string | null;
  inputTokens: number;
  outputTokens: number;
  cost: number;
  models: string[];
  at: number;
}

function rowsToReceipts(rows: Record<string, unknown>[]): Receipt[] {
  const by = new Map<string, Receipt>();
  for (const r of rows) {
    const k = String(r.run_key);
    const cur = by.get(k) ?? { runKey: k, title: String(r.title ?? ''), taskId: (r.task_id as string) ?? null, scheduleId: (r.schedule_id as string) ?? null, inputTokens: 0, outputTokens: 0, cost: 0, models: [], at: 0 };
    cur.inputTokens += Number(r.input_tokens);
    cur.outputTokens += Number(r.output_tokens);
    cur.cost += Number(r.cost);
    cur.models.push(String(r.model));
    cur.at = Math.max(cur.at, Number(r.updated_at));
    by.set(k, cur);
  }
  return [...by.values()].sort((a, b) => b.at - a.at);
}

export function runCost(store: AgentStore, owner: string, runKey: string): Receipt | null {
  ensure(store.db);
  const rows = store.db.prepare('SELECT * FROM spend_usage WHERE owner = ? AND run_key = ?').all(accountOf(owner), runKey) as Record<string, unknown>[];
  return rowsToReceipts(rows)[0] ?? null;
}
export const taskReceipt = (store: AgentStore, owner: string, taskId: string) => runCost(store, owner, `task:${taskId}`);

export function monthTotal(store: AgentStore, owner: string, month = monthOf()): { cost: number; inputTokens: number; outputTokens: number } {
  ensure(store.db);
  const r = store.db.prepare('SELECT COALESCE(SUM(cost),0) c, COALESCE(SUM(input_tokens),0) i, COALESCE(SUM(output_tokens),0) o FROM spend_usage WHERE owner = ? AND month = ?').get(accountOf(owner), month) as { c: number; i: number; o: number };
  return { cost: Number(r.c), inputTokens: Number(r.i), outputTokens: Number(r.o) };
}

export function recentReceipts(store: AgentStore, owner: string, limit = 30): Receipt[] {
  ensure(store.db);
  const keys = store.db.prepare('SELECT run_key, MAX(updated_at) u FROM spend_usage WHERE owner = ? GROUP BY run_key ORDER BY u DESC LIMIT ?').all(accountOf(owner), limit) as { run_key: string }[];
  if (!keys.length) return [];
  const rows = store.db
    .prepare(`SELECT * FROM spend_usage WHERE owner = ? AND run_key IN (${keys.map(() => '?').join(',')})`)
    .all(accountOf(owner), ...keys.map((k) => k.run_key)) as Record<string, unknown>[];
  return rowsToReceipts(rows);
}

export interface ScheduleEstimate {
  scheduleId: string;
  title: string;
  runsPerMonth: number;
  pastRuns: number;
  avgTokens: number;
  avgCost: number;
  monthlyCost: number | null;
  monthlyTokens: number | null;
}

export function runsPerMonth(s: { cron: string | null; intervalSec: number | null; timezone: string }, from = Date.now()): number {
  const end = from + 30 * 86_400_000;
  let t = from;
  let n = 0;
  for (let i = 0; i < 3000; i++) {
    let next: number;
    try {
      next = computeNextRun({ cron: s.cron, intervalSec: s.intervalSec, timezone: s.timezone }, t);
    } catch {
      break;
    }
    if (!Number.isFinite(next) || next <= t || next > end) break;
    n++;
    t = next;
  }
  return n;
}

/** Estimated monthly cost of each active schedule: its average past run times how often it runs. */
export function scheduleEstimates(store: AgentStore, owner: string): ScheduleEstimate[] {
  ensure(store.db);
  const acct = accountOf(owner);
  const schedules = store.listSchedules(owner).filter((s) => s.enabled && (s.cron || s.intervalSec));
  return schedules.map((s) => {
    const rows = store.db
      .prepare('SELECT run_key, SUM(input_tokens + output_tokens) tok, SUM(cost) c, MAX(updated_at) u FROM spend_usage WHERE owner = ? AND schedule_id = ? GROUP BY run_key ORDER BY u DESC LIMIT 10')
      .all(acct, s.id) as { tok: number; c: number }[];
    const n = rows.length;
    const avgTokens = n ? Math.round(rows.reduce((a, r) => a + Number(r.tok), 0) / n) : 0;
    const avgCost = n ? rows.reduce((a, r) => a + Number(r.c), 0) / n : 0;
    const per = runsPerMonth(s);
    return { scheduleId: s.id, title: s.title, runsPerMonth: per, pastRuns: n, avgTokens, avgCost, monthlyCost: n ? avgCost * per : null, monthlyTokens: n ? avgTokens * per : null };
  });
}

const checkedIn = new Set<string>();

/**
 * Called before each model step. Returns a line to stop with when the monthly limit is reached or the
 * user said not to keep paying for this task; null to go on.
 */
export async function spendGate(ctx: ToolContext): Promise<string | null> {
  try {
    if (ctx.mode === 'voice') return null;
    const store = ctx.services.store;
    const s = getSpendSettings(store, ctx.owner);
    if (!s.monthlyLimitUsd && !s.checkInUsd) return null;
    if (s.monthlyLimitUsd) {
      const m = monthTotal(store, ctx.owner);
      if (m.cost >= s.monthlyLimitUsd) {
        const key = `limit:${runKeyOf(ctx)}`;
        if (!checkedIn.has(key)) {
          checkedIn.add(key);
          logActivity(store.db, ctx.owner, { kind: 'spend', title: 'Monthly limit reached', detail: `$${m.cost.toFixed(2)} of $${s.monthlyLimitUsd.toFixed(2)} this month`, outcome: 'stopped', taskId: ctx.taskId });
        }
        return `I stopped here: this month's spending reached your limit ($${m.cost.toFixed(2)} of $${s.monthlyLimitUsd.toFixed(2)}). Raise the limit on the Spending page to let me go on.`;
      }
    }
    if (s.checkInUsd && ctx.taskId && ctx.ask) {
      const key = `task:${ctx.taskId}`;
      const r = runCost(store, ctx.owner, key);
      if (r && r.cost >= s.checkInUsd && !checkedIn.has(key)) {
        checkedIn.add(key);
        const ans = await ctx.ask({
          kind: 'approval',
          title: 'Keep going?',
          body: `This task has cost about $${r.cost.toFixed(2)} so far, past your check-in amount of $${s.checkInUsd.toFixed(2)}. Approve to let it finish.`,
          headline: r.title,
          fields: [
            { label: 'Cost so far', value: `$${r.cost.toFixed(2)}` },
            { label: 'Tokens so far', value: (r.inputTokens + r.outputTokens).toLocaleString('en-US') },
          ],
          tool: 'spend_check_in',
        });
        const go = ans.decision === 'approve';
        logActivity(store.db, ctx.owner, { kind: 'spend', title: 'Cost check-in', detail: `${r.title}: $${r.cost.toFixed(2)}`, outcome: go ? 'kept going' : 'stopped', taskId: ctx.taskId });
        if (!go) return `I stopped this task at about $${r.cost.toFixed(2)}, as you asked at the cost check-in.`;
      }
    }
  } catch {
    /* never blocks the work on its own failure */
  }
  return null;
}
