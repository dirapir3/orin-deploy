import { Router, type Request } from 'express';
import { z } from 'zod';
import type { Deps } from '../app.js';
import { AppError } from '../errors.js';
import { agentOwnerKey, requesterKey } from '../middleware/auth.js';
import { parseBody } from './util.js';
import { isValidTimezone } from '../agent/cron.js';
import { ACTIVITY_KINDS, listActivity, logActivity } from '../agent/activityLog.js';
import { getSpendSettings, monthTotal, recentReceipts, scheduleEstimates, setSpendSettings } from '../agent/spend.js';
import { listCards, saveCard, isCardRow } from '../agent/cards.js';
import { connectTelegram, disconnectTelegram, getTg, handleUpdate, publicTg, setTelegramOptions } from '../agent/telegram.js';
import { getOffers, setOffers } from '../agent/offers.js';
import { requestBaseUrl } from './agentChat.js';
import { createProject, deleteProject, linkChat, listProjects, projectForChat, unlinkChat, type BuildProject } from '../agent/projects.js';

const owner = (req: Request) => agentOwnerKey(req);
const account = (req: Request) => requesterKey(req);

/**
 * Features from n8n's Nod (Apache-2.0, https://github.com/n8n-io/nod): activity log, spending
 * (receipts, monthly limit, check-in, schedule estimates), payment cards in the vault, the Telegram
 * channel and weekly job offers. All under /v1/agent/..., same auth as the rest of the agent API.
 */
export function nodRouter(deps: Deps): Router {
  const r = Router();
  const agent = deps.agent!;
  const st = agent.store;

  // ---- activity log
  r.get('/agent/activity-log', (req, res) => {
    const kind = typeof req.query.kind === 'string' && (ACTIVITY_KINDS as string[]).includes(req.query.kind) ? req.query.kind : undefined;
    const before = Number(req.query.before) || undefined;
    res.json({ entries: listActivity(st.db, owner(req), { kind, before, limit: Number(req.query.limit) || 50 }) });
  });

  // ---- spending
  const Rate = z.object({ pattern: z.string().trim().min(1).max(80), inPer1M: z.number().min(0).max(1000), outPer1M: z.number().min(0).max(1000) });
  const SpendBody = z.object({ monthlyLimitUsd: z.number().min(0).max(100000).nullable().optional(), checkInUsd: z.number().min(0).max(100000).nullable().optional(), rates: z.array(Rate).max(20).optional() });
  const spending = (o: string) => ({ settings: getSpendSettings(st, o), month: monthTotal(st, o), receipts: recentReceipts(st, o, 30), schedules: scheduleEstimates(st, o) });
  r.get('/agent/spending', (req, res) => res.json(spending(owner(req))));
  r.post('/agent/spending', (req, res) => {
    const b = parseBody(SpendBody, req.body);
    setSpendSettings(st, owner(req), { ...b, monthlyLimitUsd: b.monthlyLimitUsd ?? (b.monthlyLimitUsd === null ? null : undefined), checkInUsd: b.checkInUsd ?? (b.checkInUsd === null ? null : undefined) } as never);
    res.json(spending(owner(req)));
  });

  // ---- payment cards (details are write-only: only brand, last 4 and expiry come back)
  r.get('/agent/cards', (req, res) => res.json({ cards: listCards(st, account(req)) }));
  r.post('/agent/cards', (req, res) => {
    const b = parseBody(z.object({ label: z.string().max(60).default(''), name: z.string().trim().min(1).max(80), number: z.string().min(12).max(30), expiry: z.string().min(4).max(7), cvc: z.string().min(3).max(4), postal: z.string().max(12).optional() }), req.body);
    if (listCards(st, account(req)).length >= 5) throw new AppError('validation_error', 'The vault holds up to 5 cards.');
    try {
      const row = saveCard(st, account(req), b);
      logActivity(st.db, owner(req), { kind: 'card', title: `Card saved: ${row.name}`, outcome: 'added' });
      res.status(201).json({ cards: listCards(st, account(req)) });
    } catch (e) {
      throw new AppError('validation_error', (e as Error).message);
    }
  });
  r.delete('/agent/cards/:id', (req, res) => {
    const id = String(req.params.id ?? '');
    const row = st.listVault(account(req)).find((v) => v.id === id && isCardRow(v));
    if (!row || !st.deleteVault(account(req), id)) throw new AppError('not_found', 'Card not found.');
    logActivity(st.db, owner(req), { kind: 'card', title: `Card removed: ${row.name}`, outcome: 'removed' });
    res.json({ cards: listCards(st, account(req)) });
  });

  // ---- Telegram channel
  r.get('/agent/channels', (req, res) => res.json({ telegram: publicTg(getTg(st, owner(req))) }));
  r.post('/agent/channels/telegram', async (req, res, next) => {
    try {
      const b = parseBody(z.object({ token: z.string().min(20).max(200) }), req.body);
      const base = deps.config.agent.publicUrl || requestBaseUrl(req);
      res.json({ telegram: await connectTelegram(st, owner(req), b.token, base) });
    } catch (e) {
      next(e instanceof AppError ? e : new AppError('validation_error', (e as Error).message));
    }
  });
  r.post('/agent/channels/telegram/options', (req, res) => {
    const b = parseBody(z.object({ sendResults: z.boolean().optional(), relink: z.boolean().optional() }), req.body);
    res.json({ telegram: setTelegramOptions(st, owner(req), b) });
  });
  r.delete('/agent/channels/telegram', async (req, res) => {
    await disconnectTelegram(st, owner(req));
    res.json({ telegram: publicTg(getTg(st, owner(req))) });
  });

  // ---- weekly job offers
  r.get('/agent/job-offers', (req, res) => res.json({ offers: getOffers(st, owner(req)) }));
  r.post('/agent/job-offers', (req, res) => {
    if (!deps.config.agent.worker) throw new AppError('provider_not_configured', 'Job offers need the background worker, which is off on this server.');
    const b = parseBody(z.object({ on: z.boolean().optional(), weekday: z.number().int().min(0).max(6).optional(), hour: z.number().int().min(0).max(23).optional(), timezone: z.string().max(60).optional() }), req.body);
    res.json({ offers: setOffers(st, owner(req), { ...b, timezone: b.timezone && isValidTimezone(b.timezone) ? b.timezone : undefined }) });
  });

  // ---- project memory (agent/projects.ts): the project each chat builds
  const pub = (p: BuildProject | null) => (p ? { id: p.id, name: p.name, kind: p.kind, stack: p.stack, design: p.design, workspace: p.workspace, deployUrl: p.deployUrl, decisions: p.decisions, openIssues: p.openIssues, updatedAt: p.updatedAt } : null);
  r.get('/agent/build-projects', (req, res) => res.json({ projects: listProjects(st, owner(req), 50).map(pub) }));
  r.get('/agent/build-projects/chat/:cid', (req, res) => res.json({ project: pub(projectForChat(st, owner(req), String(req.params.cid ?? ''))) }));
  r.post('/agent/build-projects/chat/:cid', (req, res) => {
    const cid = String(req.params.cid ?? '').slice(0, 80);
    const b = parseBody(z.object({ projectId: z.string().max(80).optional(), newName: z.string().trim().min(1).max(80).optional(), unlink: z.boolean().optional() }), req.body);
    if (!cid) throw new AppError('validation_error', 'chat id needed');
    if (b.unlink) {
      unlinkChat(st, owner(req), cid);
      return res.json({ project: null });
    }
    if (b.newName) return res.json({ project: pub(createProject(st, owner(req), b.newName, { conversationId: cid })) });
    if (!b.projectId) throw new AppError('validation_error', 'projectId or newName needed');
    const p = linkChat(st, owner(req), cid, b.projectId);
    if (!p) throw new AppError('not_found', 'No such project');
    res.json({ project: pub(p) });
  });
  r.delete('/agent/build-projects/:id', (req, res) => res.json({ deleted: deleteProject(st, owner(req), String(req.params.id ?? '')) }));

  return r;
}

/** The Telegram webhook: no Orin sign-in (Telegram calls it); guarded by the random path id and Telegram's secret header. */
export function telegramWebhook(deps: Deps): Router {
  const r = Router();
  const agent = deps.agent!;
  r.post('/:hookId', async (req, res) => {
    try {
      const out = await handleUpdate(agent.store, String(req.params.hookId ?? ''), req.get('x-telegram-bot-api-secret-token') ?? undefined, req.body ?? {}, {
        startJob: (o, text, chatId) => agent.startTelegramJob(o, text, chatId),
        answerPrompt: (o, id, d) => !!agent.answerPrompt(o, id, d),
      });
      res.status(out.status).json({ ok: out.status === 200 });
    } catch {
      res.status(200).json({ ok: true });
    }
  });
  return r;
}
