import { projectForChat, projectPrompt } from './projects.js';
import { backgroundAi } from '../ai/userKeys.js';
import { researchPageHtml, reportSummary } from './researchPage.js';
import { tgApproval, tgNotify } from './telegram.js';
import { writeProcedure, worthWriting } from './procedures.js';
import { taskReceipt } from './spend.js';
import { knowHowFor } from './knowledge.js';
import { getMemorySettings, MEMORY_TOOLS, memoryContext } from './memory.js';
import { isQuietResult } from './powers.js';
import { join, resolve } from 'node:path';
import { offAppsNotice, withoutOffApps } from './apps.js';
import type { AppConfig } from '../config.js';
import type { FetchLike } from '../ai/http.js';
import type { ChatProvider, ProviderMessage } from '../ai/types.js';
import { logger } from '../logger.js';
import { AgentStore, type PromptRec, type Task } from './store.js';
import { buildToolRegistry } from './tools/index.js';
import type { AgentServices, AskInput, AskResult, ToolContext, ToolRegistry } from './tools/types.js';
import { runAgent, type AgentEvent } from './loop.js';
import { buildAgentSystemPrompt } from './persona.js';
import { webSearch, fetchReadable, type SearchResult } from './tools/web.js';
import { computeNextRun } from './tools/tasks.js';
import type { LookupFn } from './net.js';
import { createSandboxManager } from './sandbox/index.js';
import { chatRuns, type ChatRun } from './chatRuns.js';
import { RunJournal, carryOn, type RecoveryHost } from './runJournal.js';
import { amendments, taskKey } from './amendments.js';

export interface AgentRuntimeOptions {
  config: AppConfig;
  provider: ChatProvider | null;
  fetchImpl?: FetchLike;
  lookup?: LookupFn;
  store?: AgentStore;
  /** start the background worker + scheduler timers (off in most tests) */
  startBackground?: boolean;
}

/** Human names for tools, for the capabilities list and the "not set up" persona section. */
export const CAPABILITY_NAMES: Record<string, string> = {
  run_code: 'Run code / build apps (sandbox)',
  browse: 'Full headless browser (Chromium; the lightweight browser_open/browser_submit tools work without it)',
  gmail_search: 'Gmail',
  calendar_list_events: 'Google Calendar',
  drive_search: 'Google Drive',
  github_list_repos: 'GitHub',
  notion_search: 'Notion',
  slack_list_channels: 'Slack',
  expo_check: 'Expo iOS builds (EAS cloud, no Mac)',
  generate_image: 'Image generation',
};

/**
 * Owns the agent's state and background machinery: tool registry, SQLite store, job queue worker
 * and the cron scheduler.
 */
/** A task result longer than this goes into a note; chat gets the opening and the note's card. */
export const LONG_RESULT_CHARS = 1600;

/** waits before a job parked for AI quota carries on: 20 min, 1 h, then every 3 h (Gemini's free day resets at midnight Pacific) */
export const PARK_WAITS = [20 * 60_000, 60 * 60_000, 3 * 60 * 60_000];
export const MAX_PARKS = Number(process.env.ORIN_MAX_PARKS ?? 6);

/** every model in the chain failed on a rate limit or used-up quota (not a bad key, not a bad request) */
export function isQuotaExhausted(e: unknown): boolean {
  const err = e as { code?: string; message?: string } | undefined;
  if (!err || typeof err.message !== 'string') return false;
  if (err.code === 'cancelled' || err.code === 'invalid_api_key' || err.code === 'validation_error') return false;
  if (err.code === 'provider_rate_limited') return true;
  return /daily quota|quota (reached|exceeded|used up)|RESOURCE_EXHAUSTED|rate.?limit|HTTP 429/i.test(err.message);
}

/** The opening of a long result for chat: whole paragraphs up to about 600 characters, and a pointer to the note. */
export function shortResult(text: string): string {
  const paras = text.trim().split(/\n{2,}/);
  let out = '';
  for (const p of paras) {
    if (/^#{1,4}\s/.test(p.trim()) && out) break;
    if ((out + p).length > 600 && out) break;
    out += (out ? '\n\n' : '') + p.trim();
    if (out.length > 600) break;
  }
  if (out.length > 700) out = `${out.slice(0, 680).replace(/\s+\S*$/, '')}…`;
  return `${out.replace(/^#+\s*/, '')}\n\nThe full write-up is in the note below.`;
}

export class AgentRuntime {
  readonly store: AgentStore;
  readonly tools: ToolRegistry;
  readonly services: AgentServices;
  readonly config: AppConfig;
  private provider: ChatProvider | null;
  /** the user's own AI key (Profile > AI keys), per account; kept in memory only, refreshed by each chat */
  private userProviders = new Map<string, { p: ChatProvider; until: number }>();

  setUserProvider(account: string, p: ChatProvider | null): void {
    if (p) this.userProviders.set(account, { p, until: Date.now() + 12 * 3600_000 });
    else this.userProviders.delete(account);
  }

  /** the provider for one owner's background work: their own key when they set one, else the server's */
  providerFor(owner: string): ChatProvider | null {
    const account = owner.split('#')[0]!;
    const u = this.userProviders.get(account);
    if (u && u.until > Date.now()) return u.p;
    // after a restart (or 12 h without a chat): rebuild it from the keys the app last chose
    const restored = backgroundAi(this.store, account, this.config, { chat: this.provider, agent: this.provider }, this.services?.fetchImpl);
    if (restored) {
      this.userProviders.set(account, { p: restored, until: Date.now() + 12 * 3600_000 });
      return restored;
    }
    return this.provider;
  }
  private timers: NodeJS.Timeout[] = [];
  private running = new Map<string, AbortController>();
  private active = 0;
  private draining: Promise<void> = Promise.resolve();
  private waiters = new Map<string, (r: AskResult) => void>();
  /** how many background tasks run at once (a task waiting for the user must not block the rest) */
  static readonly CONCURRENCY = 3;

  constructor(o: AgentRuntimeOptions) {
    this.config = o.config;
    this.provider = o.provider;
    const dataDir = resolve(o.config.agent.dataDir);
    this.store = o.store ?? new AgentStore(o.config.agent.dataDir === ':memory:' ? ':memory:' : join(dataDir, 'orin-agent.sqlite'));
    this.tools = buildToolRegistry();
    this.services = {
      config: o.config,
      store: this.store,
      fetchImpl: o.fetchImpl ?? fetch,
      lookup: o.lookup,
      mediaDir: o.config.agent.dataDir === ':memory:' ? join(process.cwd(), '.orin-media-test') : join(dataDir, 'media'),
      llm: () => (this.provider ? { provider: this.provider, model: o.config.chat.model, fastModel: o.config.chat.fastModel } : null),
      enqueue: () => this.kick(),
    };
    this.services.sandboxes = createSandboxManager(this.services);
    // chat replies are written down as they go, so a restart does not lose them (runJournal.ts)
    chatRuns.journal = new RunJournal(this.store.db);
    if (o.startBackground) this.start();
  }

  /** What carrying a chat run on needs from the runtime (runJournal.ts). */
  recoveryHost(): RecoveryHost {
    return {
      continueInBackground: (owner, o) => this.continueInBackground(owner, o),
      closePromptsFor: (linkId) => {
        const now = Date.now();
        return Number(this.store.db.prepare("UPDATE prompts SET status = 'expired', answered_at = ? WHERE task_id = ? AND status = 'pending'").run(now, linkId).changes);
      },
      deliverReply: (owner, conversationId, replyId, text) => {
        this.store.addInbox(owner, 'reply', 'Reply', text, conversationId, replyId ?? undefined);
      },
    };
  }

  /**
   * Chat replies that were working when the server stopped: put back at once (same id and events,
   * so the app reconnects to them), then carried on from their last checkpoint after `delayMs`,
   * which gives the old server instance of a redeploy time to stop first.
   */
  recoverChatRuns(delayMs: number): ChatRun[] {
    const journal = chatRuns.journal;
    if (!journal) return [];
    const runs = journal.interrupted();
    for (const run of runs) {
      chatRuns.adopt(run);
      // Stop while it waits: it simply ends, nothing is carried on
      run.controller.signal.addEventListener('abort', () => {
        if (run.done) return;
        run.outcome = { status: 'cancelled' };
        run.end();
        journal.close(run, 'cancelled');
      });
    }
    if (runs.length) {
      logger.info('chat replies interrupted by a restart', { count: runs.length });
      const go = () => {
        for (const run of runs) {
          if (run.done) continue;
          try {
            carryOn(journal, this.recoveryHost(), run, 'restart');
          } catch (err) {
            logger.warn('could not carry on a chat reply', { err: String(err) });
          }
        }
      };
      if (delayMs <= 0) go();
      else setTimeout(go, delayMs).unref?.();
    }
    return runs;
  }

  get enabled(): boolean {
    return Boolean(this.provider);
  }

  private started = false;

  /** Swap the model (admin page saved new keys). Running tasks finish on the old one. */
  setProvider(provider: ChatProvider | null) {
    this.provider = provider;
  }

  /** Starts the worker + scheduler if the agent became usable after a settings change. */
  ensureStarted() {
    if (this.enabled && !this.started) this.start();
  }

  start() {
    this.started = true;
    const requeued = this.store.requeueStale();
    if (requeued) logger.info('requeued tasks interrupted by a restart', { requeued });
    try {
      this.recoverChatRuns(Number(process.env.ORIN_RUN_RECOVERY_DELAY_MS ?? 60_000));
    } catch (err) {
      logger.warn('could not put back interrupted chat replies', { err: String(err) });
    }
    if (this.config.agent.worker) {
      this.timers.push(setInterval(() => this.kick(), this.config.agent.workerPollMs));
      this.timers.push(setInterval(() => this.tickScheduler(), this.config.agent.schedulerTickMs));
      // Render's free plan sleeps after 15 minutes without requests, which would kill a build the
      // user left running with the app closed. While work is going, knock on our own front door.
      const url = this.config.agent.publicUrl;
      if (url.startsWith('https://') && process.env.RENDER) {
        this.timers.push(
          setInterval(() => {
            if (this.running.size || chatRuns.anyActive()) void fetch(`${url}/v1/health`, { signal: AbortSignal.timeout(20_000) }).catch(() => undefined);
          }, 4 * 60_000),
        );
      }
      for (const t of this.timers) t.unref();
    }
  }

  async stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.started = false;
    for (const c of this.running.values()) c.abort();
    await this.draining.catch(() => undefined);
    await this.services.sandboxes?.closeAll().catch(() => undefined);
  }

  // ------------------------------------------------------------------ scheduler
  tickScheduler(now = Date.now()): string[] {
    const created: string[] = [];
    // Due reminders are sent to the user's chat (the phone also shows a local notification).
    for (const r of this.store.dueReminders(now)) {
      this.store.markReminderDone(r.id);
      this.store.addInbox(r.owner, 'reminder', 'Reminder', r.text, r.id);
    }
    this.store.expirePrompts(now);
    for (const s of this.store.dueSchedules(now)) {
      const once = !s.cron && !s.intervalSec;
      let next: number;
      if (once) next = s.nextRunAt;
      else {
        try {
          next = computeNextRun(s, now);
        } catch {
          this.store.updateSchedule(s.owner, s.id, { enabled: false });
          continue;
        }
      }
      const skill = s.skillId ? this.store.getSkill(s.owner, s.skillId) : null;
      const task = skill
        ? this.store.createTask(s.owner, 'skill', `${s.title}`, { skillId: skill.id, extra: s.prompt, timezone: s.timezone, saveAsNote: false }, s.id)
        : this.store.createTask(s.owner, 'agent', s.title, { prompt: s.prompt, timezone: s.timezone, saveAsNote: false }, s.id);
      this.store.markScheduleRun(s.id, now, next, task.id);
      // A one-time schedule runs once and then stays in the list, switched off.
      if (once) this.store.updateSchedule(s.owner, s.id, { enabled: false });
      created.push(task.id);
    }
    if (created.length) this.kick();
    return created;
  }

  // ------------------------------------------------------------------ worker
  /** Start running queued tasks, up to CONCURRENCY at once. */
  kick() {
    if (!this.config.agent.worker) return;
    while (this.active < AgentRuntime.CONCURRENCY) {
      const task = this.store.claimNextTask();
      if (!task) break;
      this.active++;
      const p = this.runTask(task).finally(() => {
        this.active--;
        this.kick();
      });
      this.draining = Promise.all([this.draining, p]).then(() => undefined);
    }
  }

  /** Runs queued tasks until the queue is empty (one at a time). Exposed for tests. */
  async drain(): Promise<void> {
    for (;;) {
      const task = this.store.claimNextTask();
      if (!task) return;
      await this.runTask(task);
    }
  }

  // ------------------------------------------------------------------ approvals and questions
  /**
   * Shows the user an approval card or question and waits for the answer. In chat the card is
   * streamed to the open conversation (onCreated); in background tasks it also goes to the inbox
   * so the phone notifies the user.
   */
  ask(owner: string, input: AskInput, o: { signal: AbortSignal; timeoutMs: number; taskId?: string; linkId?: string; onCreated?: (p: PromptRec) => void }): Promise<AskResult> {
    // linkId: the Activity id a chat reply's ask belongs to ("reply:<run id>"), so its task page shows it under Input required
    const p = this.store.createPrompt(owner, { kind: input.kind, title: input.title, body: input.body, headline: input.headline, content: input.content, url: input.url, image: input.image, secret: input.secret, fields: input.fields, choices: input.choices, taskId: o.taskId ?? o.linkId ?? null, tool: input.tool ?? null, expiresAt: Date.now() + o.timeoutMs });
    if (o.taskId) {
      this.store.addTaskEvent(o.taskId, 'waiting', `Waiting for you: ${input.title}`);
      this.store.addInbox(owner, input.kind === 'approval' ? 'approval' : 'question', input.kind === 'approval' ? `Approve? ${input.title}` : input.title, input.body, p.id);
      void tgApproval(this.store, owner, { id: p.id, kind: input.kind, title: input.title, body: input.body, secret: !!input.secret, fields: input.fields?.map((f) => ({ label: f.label, value: String(f.value) })) });
    }
    o.onCreated?.(p);
    return new Promise<AskResult>((resolve) => {
      let done = false;
      const finish = (r: AskResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        o.signal.removeEventListener('abort', onAbort);
        this.waiters.delete(p.id);
        if (o.taskId) this.store.addTaskEvent(o.taskId, 'answered', r.decision === 'answer' ? `You answered: ${r.answer ?? ''}`.slice(0, 200) : r.decision === 'done' ? 'You did the step' : `You chose: ${r.decision}`);
        resolve(r);
      };
      const timer = setTimeout(() => {
        this.store.resolvePrompt(p.id, 'expired', 'expired', null);
        finish({ decision: 'expired', answer: null });
      }, o.timeoutMs);
      timer.unref?.();
      const onAbort = () => {
        this.store.resolvePrompt(p.id, 'cancelled', 'cancelled', null);
        finish({ decision: 'cancelled', answer: null });
      };
      if (o.signal.aborted) return onAbort();
      o.signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.set(p.id, finish);
    });
  }

  /** The user's answer from the app. Returns the updated prompt, or null when it is not pending. */
  answerPrompt(owner: string, id: string, decision: 'approve' | 'deny' | 'change' | 'answer' | 'done', text?: string): PromptRec | null {
    const p = this.store.getPrompt(owner, id);
    if (!p || p.status !== 'pending') return null;
    const answer = text?.trim() || (decision === 'answer' ? '' : null);
    if (!this.store.resolvePrompt(id, 'answered', decision, answer)) return null;
    const w = this.waiters.get(id);
    if (w) w({ decision, answer });
    else this.store.resolvePrompt(id, 'expired', 'expired', null); // nobody is waiting any more (server restarted)
    return this.store.getPrompt(owner, id);
  }

  cancelTask(owner: string, id: string): boolean {
    const t = this.store.getTask(owner, id);
    if (!t || (t.status !== 'queued' && t.status !== 'running')) return false;
    this.running.get(id)?.abort();
    this.store.finishTask(id, 'cancelled', { error: 'Cancelled by the user.' });
    return true;
  }

  private async runTask(task: Task) {
    const ctrl = new AbortController();
    this.running.set(task.id, ctrl);
    this.store.bumpUsage(task.owner, 'tasks');
    const timeout = setTimeout(() => ctrl.abort(), 45 * 60_000);
    this.store.addTaskEvent(task.id, 'started', 'Started');
    try {
      if (!this.providerFor(task.owner)) throw new Error('No AI model is configured on the server.');
      const tz = typeof task.input.timezone === 'string' ? task.input.timezone : undefined;
      if (task.kind === 'deep_research') {
        const { report, noteId, summary } = await this.deepResearch(task, ctrl.signal);
        this.store.finishTask(task.id, 'done', { result: `${summary}\n\n${report}`.trim(), noteId });
        // chat gets the short version and a card that opens the page (see the inbox routes' card field)
        this.store.addInbox(task.owner, 'task_done', task.title, summary, task.id);
      } else {
        let prompt = String(task.input.prompt ?? '');
        if (task.kind === 'skill') {
          const skill = this.store.getSkill(task.owner, String(task.input.skillId ?? ''));
          if (!skill) throw new Error('The skill no longer exists.');
          prompt = `Run the skill "${skill.name}".\n\nInstructions:\n${skill.instructions}${task.input.extra ? `\n\nExtra context: ${String(task.input.extra)}` : ''}`;
        }
        const { text, handedOff, noteId: madeNote } = await this.runAgentTask(task, prompt, tz, ctrl.signal);
        if (handedOff) {
          // the next part picks up from here and brings the result to the user
          this.store.finishTask(task.id, 'done', { result: text });
          this.store.addTaskEvent(task.id, 'done', 'Carrying on in the next part');
          return;
        }
        let noteId: string | null = madeNote;
        if (task.input.saveAsNote && text.trim()) noteId = this.store.createNote(task.owner, task.title, text, 'task').id;
        // a scheduled check-in with nothing to report stays in Activity and never reaches the chat;
        // a teammate's part goes back to the agent that asked for it, not to the user
        const quiet = !!task.scheduleId && isQuietResult(text);
        // Sesame flow: chat gets a short result and a card; a long write-up goes into a note the card opens
        let chatText = text;
        if (!quiet && !task.input.teamFrom && !noteId && text.length > LONG_RESULT_CHARS) {
          noteId = this.store.createNote(task.owner, task.title, text, 'task').id;
          chatText = shortResult(text);
        }
        this.store.finishTask(task.id, 'done', { result: quiet ? 'Nothing needed you.' : text, noteId });
        if (!quiet && !task.input.teamFrom) this.store.addInbox(task.owner, task.scheduleId ? 'schedule_done' : 'task_done', task.title, chatText, task.id);
        // Telegram channel (agent/telegram.ts): a job from Telegram answers there; others when the user turned results on
        if (!quiet && !task.input.teamFrom && !task.input.teamTask) void tgNotify(this.store, task.owner, task.input.telegramChat ? chatText : `${task.title}\n\n${chatText}`, { fromTelegram: !!task.input.telegramChat });
        if (quiet) {
          this.store.addTaskEvent(task.id, 'done', 'Nothing to report');
          return;
        }
      }
      this.store.addTaskEvent(task.id, 'done', 'Finished');
    } catch (e) {
      const msg = ctrl.signal.aborted ? 'Cancelled or timed out.' : (e as Error)?.message ?? String(e);
      // every AI model is out of quota (the server's free Gemini keys hit their daily limit and the
      // user's own key, if any, failed too): park the job and carry on from its checkpoint later,
      // instead of ending it. A few times at most, so a quota that never comes back still ends it.
      if (!ctrl.signal.aborted && isQuotaExhausted(e) && task.kind !== 'deep_research') {
        const parks = (typeof task.input.parks === 'number' ? task.input.parks : 0) + 1;
        if (parks <= MAX_PARKS) {
          const waitMs = PARK_WAITS[Math.min(parks - 1, PARK_WAITS.length - 1)]!;
          const cur = this.store.getTaskById(task.id)?.input ?? task.input;
          this.store.updateTaskInput(task.id, { ...cur, parks, parked: true });
          if (this.store.parkTask(task.id, Date.now() + waitMs)) {
            const mins = Math.round(waitMs / 60_000);
            this.store.addTaskEvent(task.id, 'waiting', `Every AI model is out of quota right now. Waiting ${mins} min, then carrying on from the last finished step (try ${parks} of ${MAX_PARKS}).`);
            if (parks === 1) this.store.addInbox(task.owner, 'task_waiting', task.title, `The AI is out of quota for now, so this is paused, not lost. I'll pick it up from the last finished step in about ${mins} minutes. Adding your OmniRoute key in AI setup keeps long jobs from pausing.`, task.id);
            logger.warn('background task parked: AI quota used up', { taskId: task.id, parks, waitMs });
            return;
          }
        }
      }
      this.store.addTaskEvent(task.id, 'error', msg);
      const cancelledByUser = this.store.getTaskById(task.id)?.status === 'cancelled';
      this.store.finishTask(task.id, ctrl.signal.aborted ? 'cancelled' : 'failed', { error: msg });
      if (!cancelledByUser) this.store.addInbox(task.owner, 'task_failed', task.title, `This task did not finish: ${msg}`, task.id);
      if (!cancelledByUser && task.input.telegramChat) void tgNotify(this.store, task.owner, `This did not finish: ${msg}`, { fromTelegram: true });
      logger.warn('background task failed', { taskId: task.id, err: msg });
    } finally {
      clearTimeout(timeout);
      this.running.delete(task.id);
      amendments.close(taskKey(task.id));
    }
  }

  toolContext(owner: string, signal: AbortSignal, mode: ToolContext['mode'], baseUrl: string, timezone?: string, taskId?: string): ToolContext {
    const ctx: ToolContext = { owner, services: this.services, signal, mode, baseUrl: this.config.agent.publicUrl || baseUrl, timezone, taskId, secrets: new Set() };
    if (taskId) ctx.ask = (input) => this.ask(owner, input, { signal, timeoutMs: 30 * 60_000, taskId });
    return ctx;
  }

  /** Capabilities that exist but are not configured, as {name, needs}. */
  unavailable(owner: string): { name: string; needs: string }[] {
    const seen = new Set<string>();
    const out: { name: string; needs: string }[] = [];
    for (const s of this.tools.status(owner, this.services)) {
      const name = CAPABILITY_NAMES[s.name];
      if (!s.live && name && !seen.has(name) && s.needs) {
        seen.add(name);
        out.push({ name, needs: s.needs });
      }
    }
    return out;
  }

  /**
   * Hands a long job on to a background task that picks up exactly where `messages` left off
   * (same transcript, fresh step budget), so work never stops halfway at a step limit and the
   * user is never asked to say "continue". Returns the line to tell the user, or null when the
   * chain of continuations is used up.
   */
  /** a message the user sent on Telegram (agent/telegram.ts): runs as a background job that answers there */
  startTelegramJob(owner: string, text: string, chatId: number): string {
    const title = text.replace(/\s+/g, ' ').trim().slice(0, 80) || 'Telegram message';
    const t = this.store.createTask(owner, 'agent', title, {
      prompt: `[The user wrote this to you on Telegram. Your final answer is sent back to them in Telegram, so keep it short and plain text.]\n${text.slice(0, 6000)}`,
      telegramChat: chatId,
      saveAsNote: false,
    });
    this.store.addTaskEvent(t.id, 'queued', 'From Telegram');
    this.kick();
    return t.id;
  }

  continueInBackground(owner: string, o: { title: string; prompt: string; messages: ProviderMessage[]; conversationId?: string | null; timezone?: string; part?: number; from?: string }): string | null {
    const part = (o.part ?? 0) + 1;
    if (part > this.config.agent.maxContinuations) return null;
    const resume = compactTranscript(o.messages.filter((m, i) => !(i === 0 && m.role === 'system')));
    const t = this.store.createTask(owner, 'agent', o.title.slice(0, 120), {
      prompt: o.prompt.slice(0, 8000),
      resume,
      part,
      ...(o.conversationId ? { conversationId: o.conversationId } : {}),
      ...(o.timezone ? { timezone: o.timezone } : {}),
    });
    this.store.addTaskEvent(t.id, 'queued', part === 1 ? 'Carrying on in the background' : `Carrying on (part ${part + 1})`);
    // what the user writes in the chat from now on reaches the background task (agent/amendments.ts)
    if (o.from) amendments.redirect(o.from, taskKey(t.id));
    this.kick();
    return part === 1
      ? "This is taking a while, so I'm carrying on in the background. I'll post the result here as soon as it's done, you don't need to ask again."
      : "Still going in the background. I'll post the result here when it's done.";
  }

  private async runAgentTask(task: Task, prompt: string, tz: string | undefined, signal: AbortSignal): Promise<{ text: string; handedOff: boolean; noteId: string | null }> {
    const provider = this.providerFor(task.owner)!;
    const appsOff = this.store.appsOff(task.owner);
    // long-term memory (agent/memory.ts): the facts and earlier conversations that fit this task, unless memory is off
    const memSettings = getMemorySettings(this.store, task.owner);
    const tools = withoutOffApps(this.tools.available(task.owner, this.services, { inTask: true }), appsOff).filter((t) => memSettings.enabled || !MEMORY_TOOLS.has(t.name));
    const recall = memSettings.enabled ? memoryContext(this.store, task.owner, { query: prompt.slice(0, 4000), conversationId: typeof task.input.conversationId === 'string' ? task.input.conversationId : null }) : { memories: [], episodesText: '' };
    const memories = [...recall.memories, ...this.store.listLessons(task.owner).filter((l) => !recall.memories.some((m) => m.id === l.id))];
    let system = buildAgentSystemPrompt(undefined, 'task', { character: task.owner.includes('#') ? task.owner.split('#')[1] : 'orin', timezone: tz, memories, recall: recall.episodesText, memoryOff: !memSettings.enabled, knowHow: knowHowFor(this.store, task.owner, prompt), tools: tools.map((t) => t.name), unavailable: [...this.unavailable(task.owner), ...offAppsNotice(appsOff)], inTask: true });
    const resume = Array.isArray(task.input.resume) ? (task.input.resume as ProviderMessage[]) : null;
    // A checkpoint means a server restart interrupted this task mid-way: carry on from it, a few times at most.
    // a job parked for AI quota (see runTask) carries on from its checkpoint without counting as a restart
    const parked = task.input.parked === true;
    if (parked) {
      this.store.updateTaskInput(task.id, { ...task.input, parked: false });
      task = { ...task, input: { ...task.input, parked: false } };
      this.store.addTaskEvent(task.id, 'resumed', 'Carrying on after the AI quota pause');
    }
    const restarts = task.input.checkpoint && !parked ? (typeof task.input.restarts === 'number' ? task.input.restarts : 0) + 1 : typeof task.input.restarts === 'number' ? task.input.restarts : 0;
    if (restarts > 3) throw new Error('It was interrupted by server restarts too many times. Ask me to start it again.');
    if (restarts && !parked && task.input.checkpoint) {
      this.store.updateTaskInput(task.id, { ...task.input, restarts });
      this.store.addTaskEvent(task.id, 'resumed', 'Picking up where it left off after a server restart');
    }
    let lastSave = 0;
    const checkpoint = (msgs: ProviderMessage[]) => {
      if (Date.now() - lastSave < 45_000) return;
      lastSave = Date.now();
      const keep = msgs.filter((m, i) => !(i === 0 && m.role === 'system') && !(m.role === 'system' && m.content.startsWith('You are carrying on this job')));
      this.store.updateTaskInput(task.id, { ...task.input, resume: compactTranscript(keep), checkpoint: true, restarts });
    };
    // a job started from a chat that builds a project works on that same project (agent/projects.ts)
    const convId = typeof task.input.conversationId === 'string' ? task.input.conversationId : null;
    const proj = convId ? projectForChat(this.store, task.owner, convId) : null;
    if (proj) system = `${system}\n\n${projectPrompt(proj)}`;
    const messages: ProviderMessage[] = resume?.length
      ? [
          { role: 'system', content: system },
          ...resume,
          { role: 'system', content: 'You are carrying on this job in the background from where it left off (the steps above). Do not start over. Finish it and deliver the result (for an app: the APK file with sandbox_save). The user reads your final answer in their chat.' },
        ]
      : [
          { role: 'system', content: system },
          { role: 'user', content: prompt },
        ];
    const onEvent = (ev: AgentEvent) => {
      if (ev.type === 'tool_start') this.store.addTaskEvent(task.id, 'tool', ev.label);
      else if (ev.type === 'tool_end') this.store.addTaskEvent(task.id, ev.ok ? 'tool_done' : 'tool_error', ev.summary || (ev.ok ? 'Done' : 'Ran into an error'));
    };
    const res = await runAgent({
      provider,
      model: this.config.chat.model,
      messages,
      tools,
      ctx: this.toolContext(task.owner, signal, 'task', this.config.agent.publicUrl || `http://localhost:${this.config.port}`, tz, task.id),
      maxSteps: this.config.agent.taskMaxSteps,
      maxOutputTokens: this.config.agent.maxOutputTokens,
      toolTimeoutMs: this.config.agent.toolTimeoutMs,
      signal,
      onEvent,
      onCheckpoint: checkpoint,
      // background work waits out per-minute limits instead of failing the job
      providerWaitMs: 6 * 60_000,
      onProviderWait: (ms, e) => this.store.addTaskEvent(task.id, 'note', `The AI is busy (${e.code === 'provider_rate_limited' ? 'rate limit' : 'unavailable'}); trying again in ${Math.round(ms / 1000)}s`),
      // what the user says in the chat while this runs (add_to_task, or a reply that moved here)
      takeNotes: () => {
        const notes = amendments.take(taskKey(task.id));
        if (notes.length) this.store.addTaskEvent(task.id, 'note', notes.length === 1 ? 'Got your extra message' : `Got ${notes.length} extra messages`);
        return notes;
      },
      handoff: async (msgs) =>
        this.continueInBackground(task.owner, {
          title: task.title,
          prompt,
          messages: msgs,
          conversationId: typeof task.input.conversationId === 'string' ? task.input.conversationId : null,
          timezone: tz,
          part: typeof task.input.part === 'number' ? task.input.part : 0,
          from: taskKey(task.id),
        }),
    });
    if (lastSave) {
      // finished: the checkpoint is no longer needed (keeps the synced database small)
      const { resume: _r, checkpoint: _c, ...rest } = this.store.getTaskById(task.id)?.input ?? task.input;
      this.store.updateTaskInput(task.id, rest);
    }
    // cost receipt for this task (agent/spend.ts): tokens always, dollars when the user priced their model
    const rc = taskReceipt(this.store, task.owner, task.id);
    if (rc) this.store.addTaskEvent(task.id, 'receipt', `Cost: ${rc.cost > 0 ? `$${rc.cost.toFixed(rc.cost < 0.01 ? 4 : 2)}` : '$0 (free tier)'} · ${(rc.inputTokens + rc.outputTokens).toLocaleString('en-US')} tokens`);
    // procedure note (agent/procedures.ts): how this website job was done, for next time; after the result, never in its way
    if (!res.handedOff && res.text.trim() && worthWriting(res.trace)) {
      void writeProcedure(this.store, task.owner, { provider, model: this.config.chat.model }, { title: task.title, prompt, trace: res.trace ?? [] })
        .then((n) => n && this.store.addTaskEvent(task.id, 'note', `${n.updated ? 'Updated' : 'Saved'} the procedure "${n.title}" for next time`))
        .catch(() => {});
    }
    if (!res.text.trim()) throw new Error('The model returned an empty result.');
    // The result is what the user reads: the final answer, not the narration between tool calls.
    // the note or page this task made last is the card under its result in chat
    const made = [...(res.displays ?? [])].reverse().find((d) => d && (d as { kind?: string }).kind === 'note' && typeof (d as { id?: unknown }).id === 'string') as { id: string } | undefined;
    return { text: (res.reply || res.text).trim(), handedOff: !!res.handedOff, noteId: made?.id ?? null };
  }

  private async complete(messages: ProviderMessage[], signal: AbortSignal, model: string, maxOutputTokens = 1500): Promise<string> {
    let out = '';
    for await (const c of this.provider!.streamChat({ model, messages, maxOutputTokens, temperature: 0.3, signal })) {
      if (c.type === 'delta') out += c.text;
    }
    return out.trim();
  }

  /** search → read → synthesise, saved as a Markdown note with numbered citations. */
  async deepResearch(task: Task, signal: AbortSignal): Promise<{ report: string; noteId: string; summary: string }> {
    const question = String(task.input.question ?? task.title);
    const depth = String(task.input.depth ?? 'standard');
    const nQueries = depth === 'quick' ? 2 : depth === 'thorough' ? 5 : 3;
    const nSources = depth === 'quick' ? 3 : depth === 'thorough' ? 10 : 6;
    const ev = (type: string, text: string) => this.store.addTaskEvent(task.id, type, text);

    ev('plan', 'Planning searches');
    let queries: string[] = [question];
    try {
      const raw = await this.complete(
        [
          { role: 'system', content: `You plan web research. Return ONLY a JSON array of ${nQueries} short, diverse search queries (strings) that together answer the question. Today is ${new Date().toISOString().slice(0, 10)}.` },
          { role: 'user', content: question },
        ],
        signal,
        this.config.chat.fastModel,
        400,
      );
      const arr = JSON.parse(/\[[\s\S]*\]/.exec(raw)?.[0] ?? '[]') as unknown[];
      const qs = arr.filter((x): x is string => typeof x === 'string' && x.trim().length > 2).slice(0, nQueries);
      if (qs.length) queries = qs;
    } catch {
      /* fall back to the question itself */
    }

    const results: SearchResult[] = [];
    for (const q of queries) {
      if (signal.aborted) throw new Error('cancelled');
      ev('tool', `Searching: ${q}`);
      try {
        const r = await webSearch(this.services, q, signal, 6);
        for (const x of r.results) if (!results.some((y) => y.url === x.url)) results.push(x);
      } catch (e) {
        ev('tool_error', `Search failed: ${(e as Error).message}`);
      }
    }
    if (!results.length) throw new Error('Web search returned no results, so no report could be written.');

    const sources: { n: number; title: string; url: string; text: string }[] = [];
    for (const r of results) {
      if (sources.length >= nSources) break;
      if (signal.aborted) throw new Error('cancelled');
      ev('tool', `Reading ${r.url}`);
      try {
        const page = await fetchReadable(this.services, r.url, signal, 6000);
        if (page.text.length < 200) continue;
        sources.push({ n: sources.length + 1, title: page.title || r.title, url: page.url, text: page.text });
      } catch {
        // Use the snippet when the page cannot be read.
        if (r.snippet) sources.push({ n: sources.length + 1, title: r.title, url: r.url, text: r.snippet });
      }
    }
    ev('tool_done', `Read ${sources.length} sources`);

    ev('write', 'Writing the report');
    const material = sources.map((s) => `[${s.n}] ${s.title}\nURL: ${s.url}\n${s.text.slice(0, depth === 'thorough' ? 3500 : 4500)}`).join('\n\n---\n\n');
    const report = await this.complete(
      [
        {
          role: 'system',
          content:
            'You write clear, accurate research reports in Markdown. Use ONLY the provided sources; cite claims with bracketed numbers like [1] that match the sources. Structure: a title (#), a short "Summary" section (3-5 bullet points), then sections with headings, then "Open questions" if relevant. Do not include a sources list; it is appended automatically. Be honest where sources disagree or are thin.',
        },
        { role: 'user', content: `Question: ${question}\n\nSources:\n\n${material}` },
      ],
      signal,
      this.config.chat.model,
      3000,
    );
    if (!report) throw new Error('The model returned an empty report.');
    const full = `${report}\n\n## Sources\n${sources.map((s) => `${s.n}. [${s.title.replace(/[[\]]/g, '')}](${s.url})`).join('\n')}\n`;
    // Written up as a page (Sesame-style): numbered citations that jump to the sources, in the Sky/Ink look.
    // The page card arrives under the result in chat; the full Markdown stays on the task.
    ev('write', 'Making the page');
    const titleLine = /^#\s+(.+)$/m.exec(report)?.[1]?.trim();
    const pageTitle = (titleLine && titleLine.length <= 120 ? titleLine : `Research: ${question}`).slice(0, 160);
    const note = this.store.createNote(task.owner, pageTitle, researchPageHtml({ question, report, sources }), 'research', 'page');
    const bullets = reportSummary(report);
    const summary = `${bullets ? `${bullets}\n\n` : ''}The full report, with ${sources.length} cited source${sources.length === 1 ? '' : 's'}, is on the page "${note.title}".`;
    return { report: full, noteId: note.id, summary };
  }
}

/**
 * A transcript small enough to store with a task: images dropped, old tool output shortened, and
 * the oldest rounds left out when it is still too big (an assistant turn with tool calls always
 * keeps its tool results, so the transcript stays valid for every provider).
 */
export function compactTranscript(messages: ProviderMessage[], maxChars = 240_000): ProviderMessage[] {
  const toolIdx = messages.map((m, i) => (m.role === 'tool' ? i : -1)).filter((i) => i >= 0);
  const recent = new Set(toolIdx.slice(-10));
  let out: ProviderMessage[] = messages.map((m, i) => {
    const c: ProviderMessage = { ...m };
    if (c.images?.length) {
      c.content = `${c.content}\n[${c.images.length} image(s) left out]`;
      delete c.images;
    }
    const cap = m.role === 'tool' ? (recent.has(i) ? 6000 : 1500) : 12_000;
    if (c.content.length > cap) c.content = `${c.content.slice(0, cap)}\n…(cut)`;
    if (c.toolCalls) c.toolCalls = c.toolCalls.map((t) => ({ ...t, arguments: t.arguments.length > 8000 ? JSON.stringify({ note: 'arguments left out (too long); the call already ran' }) : t.arguments }));
    return c;
  });
  const size = () => JSON.stringify(out).length;
  const firstUser = out.findIndex((m) => m.role === 'user');
  let dropped = false;
  while (size() > maxChars) {
    // the oldest assistant turn after the first user message, with its tool results
    const start = out.findIndex((m, i) => i > firstUser && m.role === 'assistant');
    if (start < 0) break;
    let end = start + 1;
    while (end < out.length && out[end]?.role === 'tool') end++;
    if (end >= out.length - 2) break; // keep the latest steps
    out = [...out.slice(0, start), ...out.slice(end)];
    dropped = true;
  }
  if (dropped) out.splice(firstUser + 1, 0, { role: 'system', content: '(Some earlier steps were left out to save space.)' });
  return out;
}

