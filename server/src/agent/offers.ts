import { QUIET } from './powers.js';
import { getSetting, setSetting } from './sandbox/connections.js';
import type { AgentStore } from './store.js';
import { computeNextRun } from './tools/tasks.js';

/**
 * Job offers (idea from n8n's Nod, Apache-2.0, https://github.com/n8n-io/nod): once a week Orin reads
 * what she can reach (email, calendar, past tasks and chats' notes, connected apps) and offers at
 * most two recurring jobs she could take over for the user, each with how often it would run and an
 * estimated cost. She never sets anything up in that run: the user says yes in chat and she makes
 * the schedule then. Off by default; an ordinary schedule the user can see and pause.
 */

export interface OfferSettings {
  on: boolean;
  weekday: number;
  hour: number;
  scheduleId: string | null;
  timezone: string;
}
const DEFAULT: OfferSettings = { on: false, weekday: 0, hour: 10, scheduleId: null, timezone: 'UTC' };
const KEY = 'job_offers';

export const OFFERS_PROMPT = [
  'Weekly job offers. Look for repeated work Orin could take over for the user, using only the tools you have (skip a source you cannot reach and say nothing about it):',
  '- Email (gmail_search or email_search, last 2 weeks): the same kind of message they handle again and again (invoices to file, receipts, newsletters to summarize, replies they always write).',
  '- Calendar: recurring meetings that need prep notes or follow-ups.',
  '- task_status, list_schedules, list_goals and recall: things the user asked for more than once by hand that are not already a schedule.',
  'Pick at most 2 jobs that would clearly save the user time and that you can really do with your tools. Skip anything already scheduled.',
  'For each: one line on what you would do, how often (e.g. "every weekday at 8"), and call spending_report to give an estimated monthly cost (say $0 when on free tiers).',
  'End with: "Say yes to either and I\'ll set it up." Do not create schedules, send, post, buy or delete anything in this run.',
  `If nothing is worth offering, reply with exactly ${QUIET} and nothing else.`,
].join('\n');

export function getOffers(store: AgentStore, owner: string): OfferSettings {
  const s = { ...DEFAULT, ...getSetting<OfferSettings>(store, owner, KEY, DEFAULT) };
  if (s.scheduleId && !store.getSchedule(owner, s.scheduleId)) s.on = false;
  return s;
}

export function setOffers(store: AgentStore, owner: string, p: { on?: boolean; weekday?: number; hour?: number; timezone?: string }): OfferSettings {
  const cur = getOffers(store, owner);
  const next: OfferSettings = {
    ...cur,
    on: p.on ?? cur.on,
    weekday: Math.min(6, Math.max(0, Math.round(p.weekday ?? cur.weekday))),
    hour: Math.min(23, Math.max(0, Math.round(p.hour ?? cur.hour))),
    timezone: p.timezone || cur.timezone,
  };
  const existing = cur.scheduleId ? store.getSchedule(owner, cur.scheduleId) : null;
  if (!next.on) {
    if (existing) store.deleteSchedule(owner, existing.id);
    next.scheduleId = null;
  } else {
    const cron = `0 ${next.hour} * * ${next.weekday}`;
    const nextRunAt = computeNextRun({ cron, intervalSec: null, timezone: next.timezone }, Date.now());
    if (existing) {
      store.updateSchedule(owner, existing.id, { title: 'Job offers', prompt: OFFERS_PROMPT, cron, intervalSec: null, timezone: next.timezone, enabled: true, nextRunAt });
      next.scheduleId = existing.id;
    } else next.scheduleId = store.createSchedule(owner, { title: 'Job offers', prompt: OFFERS_PROMPT, skillId: null, cron, intervalSec: null, timezone: next.timezone, enabled: true, nextRunAt }).id;
  }
  setSetting(store, owner, KEY, next);
  return next;
}
