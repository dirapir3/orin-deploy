import { z } from 'zod';
import { completeText } from '../../ai/types.js';
import { listActivity } from '../activityLog.js';
import { saveKnowHow } from '../knowledge.js';
import { QUIET } from '../powers.js';
import { getSetting, setSetting } from '../sandbox/connections.js';
import { getSpendSettings, monthTotal, recentReceipts, scheduleEstimates, taskReceipt } from '../spend.js';
import { computeNextRun } from './tasks.js';
import { pickLogin, runMail } from './mail.js';
import { defineTool, type ToolContext } from './types.js';

/**
 * Tools for the features Orin took from n8n's Nod (Apache-2.0, https://github.com/n8n-io/nod):
 * spending receipts, the activity log, learning the user's writing style, and price watches.
 */

const usd = (n: number) => (n > 0 ? `$${n.toFixed(n < 0.01 ? 4 : 2)}` : '$0');

export const spendingReportTool = defineTool({
  name: 'spending_report',
  description:
    "What Orin's work has cost: this month's total against the user's monthly limit, the cost and tokens of recent tasks and chats (receipts), or one task's receipt, and the estimated monthly cost of each schedule. Use it when the user asks what something cost, how much they spend, or before suggesting a frequent schedule. Costs are $0 on free tiers until the user prices their own paid model on the Spending page.",
  schema: z.object({ task_id: z.string().max(80).optional().describe('One task\'s receipt') }),
  label: () => 'Checking spending…',
  handler: async (a, ctx) => {
    const st = ctx.services.store;
    if (a.task_id) {
      const r = taskReceipt(st, ctx.owner, a.task_id);
      if (!r) return { content: 'No usage recorded for that task (it may be from before receipts started, or used no model).', summary: 'No receipt' };
      return { content: `Task "${r.title}": ${usd(r.cost)}, ${r.inputTokens.toLocaleString('en-US')} tokens in, ${r.outputTokens.toLocaleString('en-US')} out (${[...new Set(r.models)].join(', ')}).`, summary: `${usd(r.cost)} for that task` };
    }
    const s = getSpendSettings(st, ctx.owner);
    const m = monthTotal(st, ctx.owner);
    const recent = recentReceipts(st, ctx.owner, 8);
    const est = scheduleEstimates(st, ctx.owner);
    const lines = [
      `This month: ${usd(m.cost)}${s.monthlyLimitUsd ? ` of a ${usd(s.monthlyLimitUsd)} limit` : ' (no monthly limit set)'}, ${(m.inputTokens + m.outputTokens).toLocaleString('en-US')} tokens.`,
      s.checkInUsd ? `Check-in: a task asks before going past ${usd(s.checkInUsd)}.` : 'No cost check-in set.',
      s.rates.length ? `Priced models: ${s.rates.map((r) => `${r.pattern} ($${r.inPer1M}/$${r.outPer1M} per 1M in/out)`).join('; ')}.` : 'No model prices entered, so every run is counted as $0 (free tiers).',
      recent.length ? `Recent:\n${recent.map((r) => `- ${r.title}: ${usd(r.cost)}, ${(r.inputTokens + r.outputTokens).toLocaleString('en-US')} tokens`).join('\n')}` : 'No runs recorded yet.',
      est.length
        ? `Schedules (estimated per month):\n${est.map((e) => `- ${e.title}: ${e.runsPerMonth} runs/month, ${e.monthlyCost == null ? 'no past runs to estimate from yet' : `about ${usd(e.monthlyCost)} (${(e.monthlyTokens ?? 0).toLocaleString('en-US')} tokens)`}`).join('\n')}`
        : '',
    ];
    return { content: lines.filter(Boolean).join('\n'), summary: `${usd(m.cost)} this month` };
  },
});

export const activityLogTool = defineTool({
  name: 'activity_log',
  description:
    "Read the user's activity log: every sign-in Orin typed from the Secure Vault, every saved card she used, every action that needed approval and what the user decided, flagged actions, spending limits and Telegram events. Use it when the user asks what you signed in to, what you sent or paid, or what happened while they were away.",
  schema: z.object({
    kind: z.enum(['sign_in', 'card', 'action', 'policy', 'spend', 'channel']).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  label: () => 'Reading the activity log…',
  handler: async (a, ctx) => {
    const rows = listActivity(ctx.services.store.db, ctx.owner, { kind: a.kind, limit: a.limit ?? 20 });
    if (!rows.length) return { content: 'The activity log is empty for that.', summary: 'Nothing logged' };
    const tz = ctx.timezone || 'UTC';
    return {
      content: rows.map((r) => `- ${new Date(r.at).toLocaleString('en-US', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' })} [${r.kind}] ${r.title}${r.outcome ? ` (${r.outcome})` : ''}${r.detail ? `: ${r.detail.replace(/\n/g, '; ').slice(0, 200)}` : ''}`).join('\n'),
      summary: `${rows.length} log entries`,
    };
  },
});

// ------------------------------------------------------------------ writing style

const STYLE_PROMPT = [
  "You study how one person writes email, from emails they SENT, so an assistant can draft in their voice.",
  'Describe their style as short instructions to the assistant: greeting and sign-off they use, length, tone and formality, punctuation and capitalization habits, emoji use, typical phrases, how they say yes/no/thanks, and how it changes with who they write to (if visible).',
  'Never copy personal details, names of other people, addresses, numbers or private content. At most 12 bullets. Start each with "- ".',
].join('\n');

function sentFolder(folders: string[]): string | null {
  const by = (re: RegExp) => folders.find((f) => re.test(f));
  return by(/^\[Gmail\]\/Sent Mail$/i) ?? by(/^(INBOX\.)?Sent( Items| Messages)?$/i) ?? by(/sent/i) ?? null;
}

async function sentSamples(ctx: ToolContext, login?: string): Promise<string[] | string> {
  const pick = pickLogin(ctx, login);
  if (typeof pick === 'string') return pick;
  const chk = await runMail(ctx, pick.row, pick.cfg, { action: 'check' });
  if (!chk.ok) return chk.error ?? 'Email sign-in failed.';
  const folder = sentFolder((chk.folders as string[]) ?? []);
  if (!folder) return 'No Sent folder found on that account.';
  const list = await runMail(ctx, pick.row, pick.cfg, { action: 'search', folder, limit: 20 });
  if (!list.ok) return list.error ?? 'Could not list sent mail.';
  const rows = ((list.messages as { uid: number }[]) ?? []).slice(0, 8);
  const out: string[] = [];
  for (const m of rows) {
    const r = await runMail(ctx, pick.row, pick.cfg, { action: 'read', uid: m.uid, folder });
    if (!r.ok) continue;
    // only what they wrote: cut the quoted thread below
    const own = String(r.text ?? '').split(/\n(?:On .{5,120}wrote:|-{2,} ?Original Message|From: )/)[0]!.trim();
    if (own.length > 20) out.push(own.slice(0, 1200));
  }
  return out;
}

export const learnWritingStyleTool = defineTool({
  name: 'learn_writing_style',
  writes: true,
  description:
    "Learn how the user writes email, from mail they sent, and save it so every draft you write for them sounds like them. With an email login in the Secure Vault (email_check works), leave samples out and it reads their Sent folder itself. With Gmail connected instead, first gmail_search 'in:sent' and read 5-8 of their sent emails, then pass the parts THEY wrote as samples. Run it when the user asks you to write like them, or before the first draft if no writing style is saved yet.",
  schema: z.object({
    samples: z.array(z.string().max(3000)).max(12).optional().describe('Text the user wrote in emails they sent (not the quoted replies)'),
    login: z.string().max(80).optional(),
  }),
  label: () => 'Learning how you write…',
  handler: async (a, ctx) => {
    let samples = (a.samples ?? []).map((s) => s.trim()).filter((s) => s.length > 20);
    if (!samples.length) {
      const got = await sentSamples(ctx, a.login);
      if (typeof got === 'string') return { ok: false, content: `${got} If Gmail is connected, read a few sent emails with gmail_search "in:sent" and pass them as samples.`, summary: 'No sent mail to learn from' };
      samples = got;
    }
    if (samples.length < 2) return { ok: false, content: 'Need at least two sent emails to learn a style from.', summary: 'Too few emails' };
    const run = ctx.runLlm ?? ctx.services.llm();
    if (!run) return { ok: false, content: 'No AI model is available right now.', summary: 'No model' };
    const style = await completeText(run.provider, {
      model: run.model,
      temperature: 0.2,
      maxOutputTokens: 900,
      signal: ctx.signal,
      messages: [
        { role: 'system', content: STYLE_PROMPT },
        { role: 'user', content: samples.map((s, i) => `EMAIL ${i + 1}:\n${s}`).join('\n\n') },
      ],
    });
    const body = style.split('\n').filter((l) => l.trim().startsWith('-')).join('\n').slice(0, 2000);
    if (!body) return { ok: false, content: 'Could not work out a style from those emails.', summary: 'Style not learned' };
    const { item } = saveKnowHow(ctx.services.store, ctx.owner, { kind: 'preference', title: 'How you write email (use for every draft)', body, appliesTo: 'email, draft, reply, write, message, writing style', source: 'user' });
    return { content: `Saved their writing style (from ${samples.length} sent emails), used for every draft from now on:\n${body}`, summary: 'Writing style learned', display: { kind: 'memory', action: 'saved', items: [item.title] } };
  },
});

// ------------------------------------------------------------------ price watch

interface Watch {
  id: string;
  item: string;
  url: string;
  target: number | null;
  currency: string;
  last: number | null;
  lowest: number | null;
  checkedAt: number | null;
  scheduleId: string;
}
const WATCHES = 'price_watches';
const getWatches = (ctx: ToolContext) => getSetting<Watch[]>(ctx.services.store, ctx.owner, WATCHES, []);
const putWatches = (ctx: ToolContext, w: Watch[]) => setSetting(ctx.services.store, ctx.owner, WATCHES, w.slice(-30));

export const watchPriceTool = defineTool({
  name: 'watch_price',
  writes: true,
  description:
    'Set up a price watch: a schedule that checks an item\'s price on a store page (once a day by default) and tells the user only when it drops (or falls under their target). Quiet otherwise. Use it for "tell me when X gets cheaper / under $Y". To stop one, delete its schedule.',
  schema: z.object({
    item: z.string().min(2).max(120).describe('What is watched, as the user says it'),
    url: z.string().url().max(1000).describe('The product page on the store'),
    target: z.number().positive().optional().describe('Tell the user when the price is at or under this'),
    currency: z.string().max(8).optional().describe('e.g. USD, BDT, EUR'),
    every_hours: z.number().int().min(6).max(168).optional().describe('How often to check, default 24'),
  }),
  label: (a) => `Watching ${a.item ?? 'the price'}…`,
  handler: async (a, ctx) => {
    const id = Math.random().toString(36).slice(2, 10);
    const hours = a.every_hours ?? 24;
    const tz = ctx.timezone || 'UTC';
    const prompt = [
      `Price watch ${id}: "${a.item}" at ${a.url}${a.target ? `, target ${a.target} ${a.currency ?? ''}`.trimEnd() : ''}.`,
      'Open the page (fetch_page, or browse when it needs a browser) and read the current price of exactly this item. Then call price_watch_check with watch_id and the price.',
      `Follow what price_watch_check says: when it says tell the user, write one or two lines (the item, the new price, the old one, the link). Otherwise reply with exactly ${QUIET}.`,
      'Read only: never add to cart, buy or sign in.',
    ].join('\n');
    const cron = hours % 24 === 0 && hours <= 24 ? `0 9 * * *` : null;
    const intervalSec = cron ? null : hours * 3600;
    const next = computeNextRun({ cron, intervalSec, timezone: tz }, Date.now());
    const s = ctx.services.store.createSchedule(ctx.owner, { title: `Price watch: ${a.item}`.slice(0, 120), prompt, skillId: null, cron, intervalSec, timezone: tz, enabled: true, nextRunAt: next });
    putWatches(ctx, [...getWatches(ctx), { id, item: a.item, url: a.url, target: a.target ?? null, currency: a.currency ?? '', last: null, lowest: null, checkedAt: null, scheduleId: s.id }]);
    const when = new Date(next).toLocaleString('en-US', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' });
    return { content: `Price watch set (schedule ${s.id}): checks ${cron ? 'every day at 9 AM' : `every ${hours} hours`}, first ${when}. It stays quiet unless the price drops${a.target ? ` or is at/under ${a.target}` : ''}.`, summary: `Watching ${a.item}`, display: { kind: 'schedule', id: s.id, title: s.title, nextRunAt: next } };
  },
});

export function decideWatch(w: Pick<Watch, 'last' | 'lowest' | 'target'>, price: number): { tell: boolean; why: string } {
  if (w.target != null && price <= w.target) return { tell: true, why: `at or under the target of ${w.target}` };
  if (w.last == null) return { tell: false, why: 'first check, price recorded' };
  if (price < w.last) return { tell: true, why: `dropped from ${w.last}` };
  return { tell: false, why: price > w.last ? `went up from ${w.last}` : 'unchanged' };
}

export const priceWatchCheckTool = defineTool({
  name: 'price_watch_check',
  writes: true,
  description: 'Inside a price watch run only: record the price you just read and learn whether to tell the user.',
  schema: z.object({ watch_id: z.string().max(20), price: z.number().nonnegative() }),
  label: () => 'Checking the price…',
  handler: async (a, ctx) => {
    const all = getWatches(ctx);
    const w = all.find((x) => x.id === a.watch_id);
    if (!w) return { ok: false, content: 'No such price watch.', summary: 'Unknown watch' };
    const d = decideWatch(w, a.price);
    w.last = a.price;
    w.lowest = w.lowest == null ? a.price : Math.min(w.lowest, a.price);
    w.checkedAt = Date.now();
    putWatches(ctx, all);
    return { content: d.tell ? `Tell the user: ${w.item} is now ${a.price} ${w.currency} (${d.why}; lowest seen ${w.lowest}). Link: ${w.url}` : `Do not tell the user (${d.why}). Reply with exactly ${QUIET}.`, summary: d.tell ? 'Price dropped' : 'No change worth telling' };
  },
});

export const nodTools = [spendingReportTool, activityLogTool, learnWritingStyleTool, watchPriceTool, priceWatchCheckTool];
