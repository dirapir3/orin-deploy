import { randomBytes, timingSafeEqual } from 'node:crypto';
import { accountOf, logActivity } from './activityLog.js';
import { getSetting, setSetting } from './sandbox/connections.js';
import type { AgentStore } from './store.js';
import { revealLogin, saveLogin } from './vault.js';

/**
 * Telegram chat channel (idea from n8n's Nod, Apache-2.0, https://github.com/n8n-io/nod): the user
 * connects their own Telegram bot (a free token from @BotFather, kept in the Secure Vault), links it
 * to their own Telegram chat with a one-time code, and then can message Orin from Telegram. Each
 * message runs as a background job; its result comes back to Telegram (and stays in the app).
 * Approvals a job needs come to Telegram as Approve / Decline buttons; anything secret is only
 * answered in the app. Only the linked chat is ever answered; everyone else gets nothing.
 *
 * The webhook URL carries a random path id and Telegram's secret-token header, so nobody else can
 * post into it. No polling, so it costs nothing while idle.
 */

export const TG_DOMAIN = 'api.telegram.org';
const KEY = 'telegram';

export interface TgSettings {
  hookId: string | null;
  secret: string | null;
  botUsername: string | null;
  linkCode: string | null;
  chatId: number | null;
  chatName: string | null;
  sendResults: boolean;
  owner: string | null;
  connectedAt: number | null;
}
const EMPTY: TgSettings = { hookId: null, secret: null, botUsername: null, linkCode: null, chatId: null, chatName: null, sendResults: true, owner: null, connectedAt: null };

export const getTg = (store: AgentStore, owner: string): TgSettings => ({ ...EMPTY, ...getSetting<TgSettings>(store, accountOf(owner), KEY, EMPTY) });
const putTg = (store: AgentStore, owner: string, s: TgSettings) => setSetting(store, accountOf(owner), KEY, s);

/** hookId -> account, kept in one setting row so the webhook finds its account without scanning */
const INDEX_OWNER = '__telegram_index__';
function index(store: AgentStore): Record<string, string> {
  return getSetting<Record<string, string>>(store, INDEX_OWNER, 'hooks', {});
}
function setIndex(store: AgentStore, m: Record<string, string>) {
  setSetting(store, INDEX_OWNER, 'hooks', m);
}

function tokenOf(store: AgentStore, owner: string): string | null {
  const row = store.listVault(accountOf(owner)).find((r) => r.domain === TG_DOMAIN);
  return row ? revealLogin(row).password : null;
}

export type Fetch = typeof fetch;
let fx: Fetch = (...a) => fetch(...a);
/** tests replace the network */
export function setTelegramFetch(f: Fetch) {
  fx = f;
}

async function tg<T = unknown>(token: string, method: string, body: Record<string, unknown>): Promise<T> {
  const r = await fx(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const j = (await r.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
  if (!j.ok) throw new Error(j.description ? `Telegram said: ${j.description}` : `Telegram answered ${r.status}`);
  return j.result as T;
}

export const TOKEN_RE = /^\d{5,12}:[A-Za-z0-9_-]{30,}$/;

export async function connectTelegram(store: AgentStore, owner: string, token: string, publicBase: string) {
  token = token.trim();
  if (!TOKEN_RE.test(token)) throw new Error('That does not look like a bot token from @BotFather (it looks like 123456789:ABC...).');
  if (!/^https:\/\//.test(publicBase)) throw new Error('Telegram needs the server to have a public https address.');
  const me = await tg<{ username: string }>(token, 'getMe', {});
  const cur = getTg(store, owner);
  const hookId = cur.hookId ?? randomBytes(12).toString('hex');
  const secret = randomBytes(24).toString('hex');
  await tg(token, 'setWebhook', { url: `${publicBase.replace(/\/$/, '')}/v1/telegram/${hookId}`, secret_token: secret, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
  saveLogin(store, accountOf(owner), { name: 'Telegram bot', domain: TG_DOMAIN, username: me.username, password: token, notes: 'Orin chat channel' });
  const linkCode = cur.chatId ? null : randomBytes(4).toString('hex');
  const next: TgSettings = { ...cur, hookId, secret, botUsername: me.username, linkCode, owner, connectedAt: Date.now() };
  putTg(store, owner, next);
  setIndex(store, { ...index(store), [hookId]: accountOf(owner) });
  logActivity(store.db, owner, { kind: 'channel', title: 'Telegram connected', detail: `@${me.username}`, outcome: 'connected' });
  return publicTg(next);
}

export async function disconnectTelegram(store: AgentStore, owner: string) {
  const cur = getTg(store, owner);
  const token = tokenOf(store, owner);
  if (token) await tg(token, 'deleteWebhook', {}).catch(() => {});
  const row = store.listVault(accountOf(owner)).find((r) => r.domain === TG_DOMAIN);
  if (row) store.deleteVault(accountOf(owner), row.id);
  if (cur.hookId) {
    const m = index(store);
    delete m[cur.hookId];
    setIndex(store, m);
  }
  putTg(store, owner, { ...EMPTY });
  logActivity(store.db, owner, { kind: 'channel', title: 'Telegram disconnected', outcome: 'disconnected' });
}

export function setTelegramOptions(store: AgentStore, owner: string, o: { sendResults?: boolean; relink?: boolean }) {
  const cur = getTg(store, owner);
  const next = { ...cur };
  if (typeof o.sendResults === 'boolean') next.sendResults = o.sendResults;
  if (o.relink) {
    next.chatId = null;
    next.chatName = null;
    next.linkCode = randomBytes(4).toString('hex');
  }
  putTg(store, owner, next);
  return publicTg(next);
}

export function publicTg(s: TgSettings) {
  return {
    connected: !!s.hookId && !!s.botUsername,
    botUsername: s.botUsername,
    linked: s.chatId != null,
    chatName: s.chatName,
    linkCode: s.linkCode,
    linkUrl: s.botUsername && s.linkCode ? `https://t.me/${s.botUsername}?start=${s.linkCode}` : null,
    sendResults: s.sendResults,
  };
}

export interface TgHooks {
  /** start a background job for the user's message; returns the task id */
  startJob: (owner: string, text: string, chatId: number) => string;
  answerPrompt: (owner: string, id: string, decision: 'approve' | 'deny') => boolean;
}

function safeEq(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

interface TgUpdate {
  message?: { chat: { id: number; first_name?: string; username?: string; type?: string }; text?: string };
  callback_query?: { id: string; data?: string; message?: { chat: { id: number } } };
}

/** The webhook. Returns quickly; Telegram retries on errors, so unknown or foreign updates just get ok. */
export async function handleUpdate(store: AgentStore, hookId: string, secretHeader: string | undefined, u: TgUpdate, hooks: TgHooks): Promise<{ status: number }> {
  const account = index(store)[hookId];
  if (!account) return { status: 404 };
  const s = getTg(store, account);
  if (!s.secret || !secretHeader || !safeEq(s.secret, secretHeader)) return { status: 401 };
  const owner = s.owner ?? account;
  const token = tokenOf(store, account);
  if (!token) return { status: 200 };
  const send = (chat: number, text: string, extra: Record<string, unknown> = {}) => tg(token, 'sendMessage', { chat_id: chat, text: text.slice(0, 4000), ...extra }).catch(() => {});

  if (u.callback_query) {
    const cq = u.callback_query;
    if (s.chatId == null || cq.message?.chat.id !== s.chatId) return { status: 200 };
    const m = (cq.data ?? '').match(/^(approve|deny):([\w-]{6,80})$/);
    let note = 'That card is no longer open.';
    if (m) {
      const ok = hooks.answerPrompt(owner, m[2]!, m[1] as 'approve' | 'deny');
      if (ok) {
        note = m[1] === 'approve' ? 'Approved' : 'Declined';
        logActivity(store.db, owner, { kind: 'channel', title: `${note} from Telegram`, detail: m[2]!, outcome: note.toLowerCase() });
      }
    }
    await tg(token, 'answerCallbackQuery', { callback_query_id: cq.id, text: note }).catch(() => {});
    return { status: 200 };
  }

  const msg = u.message;
  if (!msg?.chat || typeof msg.text !== 'string') return { status: 200 };
  const text = msg.text.trim();
  if (s.chatId == null) {
    const code = text.match(/^\/start\s+([a-f0-9]{8})$/)?.[1];
    if (code && s.linkCode && safeEq(code, s.linkCode) && msg.chat.type !== 'group' && msg.chat.type !== 'supergroup') {
      putTg(store, account, { ...s, chatId: msg.chat.id, chatName: msg.chat.first_name ?? msg.chat.username ?? 'you', linkCode: null });
      logActivity(store.db, owner, { kind: 'channel', title: 'Telegram chat linked', detail: msg.chat.username ? `@${msg.chat.username}` : String(msg.chat.first_name ?? ''), outcome: 'linked' });
      await send(msg.chat.id, "You're linked. Message me here any time, and I'll work on it and reply here. Approvals I need come with buttons.");
    }
    return { status: 200 };
  }
  if (msg.chat.id !== s.chatId) return { status: 200 }; // only the linked chat
  if (!text || text === '/start') return { status: 200 };
  hooks.startJob(owner, text, msg.chat.id);
  await tg(token, 'sendChatAction', { chat_id: msg.chat.id, action: 'typing' }).catch(() => {});
  return { status: 200 };
}

/** A job started from Telegram finished, or (sendResults on) any job did. Never throws. */
export async function tgNotify(store: AgentStore, owner: string, text: string, o: { fromTelegram?: boolean } = {}) {
  try {
    const s = getTg(store, owner);
    if (s.chatId == null || (!o.fromTelegram && !s.sendResults)) return;
    const token = tokenOf(store, owner);
    if (!token) return;
    await tg(token, 'sendMessage', { chat_id: s.chatId, text: text.slice(0, 4000) });
  } catch {
    /* the app still has it */
  }
}

/** An approval a job is waiting on: Approve / Decline buttons in Telegram (never for secrets). */
export async function tgApproval(store: AgentStore, owner: string, p: { id: string; kind: string; title: string; body: string; secret?: boolean; fields?: { label: string; value: string }[] }) {
  try {
    if (p.secret || (p.kind !== 'approval' && p.kind !== 'question')) return;
    const s = getTg(store, owner);
    if (s.chatId == null || !s.sendResults) return;
    const token = tokenOf(store, owner);
    if (!token) return;
    const lines = [p.kind === 'approval' ? `Approve? ${p.title}` : p.title, p.body, ...(p.fields ?? []).slice(0, 8).map((f) => `${f.label}: ${f.value}`)].filter(Boolean).join('\n');
    const keyboard = p.kind === 'approval' ? { reply_markup: { inline_keyboard: [[{ text: 'Approve', callback_data: `approve:${p.id}` }, { text: 'Decline', callback_data: `deny:${p.id}` }]] } } : {};
    await tg(token, 'sendMessage', { chat_id: s.chatId, text: `${lines.slice(0, 3800)}${p.kind === 'approval' ? '' : '\n\nAnswer this one in the Orin app.'}`, ...keyboard });
  } catch {
    /* the app still has it */
  }
}
