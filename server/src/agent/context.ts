import { NO_PROJECT_HINT, projectPrompt, resolveChatProject } from './projects.js';
import { knowHowFor } from './knowledge.js';
import type { AppConfig } from '../config.js';
import type { ChatProvider, ProviderMessage } from '../ai/types.js';
import { buildContext } from '../ai/context.js';
import type { ChatRequestBody } from '../schemas.js';
import type { AgentStore, Memory } from './store.js';
import { buildAgentSystemPrompt, type PersonaOptions } from './persona.js';
import { getMemorySettings, memoryContext } from './memory.js';

const KEEP_RECENT = 8;

/**
 * Character budget for the history, derived from the model's context window. Capped at about
 * 8k tokens: every message re-sends the history, and a 120k-character history made each reply slow
 * and used up free-tier token limits fast. Older turns are summarised instead (see below).
 */
export function historyBudget(config: AppConfig): number {
  return Math.min(32_000, Math.max(12_000, Math.floor(config.chat.caps.maxContext * 1.6)));
}

/** Refresh the cached summary only after this many new older messages, not on every message. */
const RESUMMARIZE_AFTER = 10;

async function summarize(provider: ChatProvider, model: string, previous: string, msgs: ProviderMessage[], signal: AbortSignal): Promise<string> {
  const transcript = msgs
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 4000)}`)
    .join('\n');
  let out = '';
  for await (const c of provider.streamChat({
    model,
    maxOutputTokens: 600,
    temperature: 0.2,
    signal,
    messages: [
      { role: 'system', content: 'Summarise the conversation so far for your own memory: key facts, decisions, user preferences, open questions and anything promised. Max 200 words, plain text.' },
      { role: 'user', content: `${previous ? `Earlier summary:\n${previous}\n\n` : ''}New messages:\n${transcript}` },
    ],
  })) {
    if (c.type === 'delta') out += c.text;
  }
  return out.trim();
}

export interface AgentContextResult {
  messages: ProviderMessage[];
  hasImages: boolean;
  summarized: boolean;
  trimmed: number;
  memories: Memory[];
  /** quick lane only: the full work prompt, swapped in when the model calls more_tools */
  fullSystem?: (tools: string[]) => string;
}

/**
 * Builds the model input: persona + remembered facts + rolling summary of older turns + recent turns.
 * Older turns beyond the budget are summarised with the fast model (cached per conversation) instead
 * of being silently dropped; if summarising fails, the oldest turns are dropped.
 */
export async function buildAgentContext(
  body: ChatRequestBody,
  config: AppConfig,
  deps: { store: AgentStore; owner: string; provider: ChatProvider; signal: AbortSignal; persona: Omit<PersonaOptions, 'memories'> },
): Promise<AgentContextResult> {
  const base = buildContext(body, config, { allowImages: config.chat.supportsVision, budget: Number.POSITIVE_INFINITY });
  let msgs = base.messages.filter((m) => m.role !== 'system');
  // buildContext already trims to its own budget; we apply the model-based budget + summaries.
  const budget = historyBudget(config);
  const size = (list: ProviderMessage[]) => list.reduce((n, m) => n + m.content.length, 0);
  let summary = '';
  let summarized = false;
  let trimmed = base.trimmed;
  const conv = body.conversationId;
  const totalBefore = body.messages.length;
  if (size(msgs) > budget && msgs.length > KEEP_RECENT) {
    const cut = msgs.length - KEEP_RECENT;
    const older = msgs.slice(0, cut);
    const cached = conv ? deps.store.getSummary(deps.owner, conv) : null;
    // `upto` counts how many messages of the full conversation the summary covers.
    const coveredInOlder = cached ? Math.max(0, cached.upto - (totalBefore - msgs.length)) : 0;
    try {
      if (cached && coveredInOlder >= older.length) summary = cached.summary;
      else if (cached && coveredInOlder > 0 && older.length - coveredInOlder < RESUMMARIZE_AFTER) {
        // Reuse the summary and keep the few messages it does not cover yet, instead of an extra
        // AI call on every message once a chat is long.
        summary = cached.summary;
        msgs = msgs.slice(coveredInOlder);
        summarized = true;
        trimmed += coveredInOlder;
      } else {
        summary = await summarize(deps.provider, config.chat.fastModel, cached?.summary ?? '', older.slice(coveredInOlder), deps.signal);
        if (conv && summary && !deps.persona.incognito) deps.store.setSummary(deps.owner, conv, totalBefore - msgs.length + cut, summary);
      }
      if (summary && !summarized) {
        msgs = msgs.slice(cut);
        summarized = true;
        trimmed += cut;
      }
    } catch {
      /* fall through to dropping */
    }
  }
  while (msgs.length > 1 && size(msgs) > budget) {
    msgs.shift();
    trimmed++;
  }
  while (msgs.length > 1 && msgs[0]!.role !== 'user') {
    msgs.shift();
    trimmed++;
  }
  // what the user taught her that fits this request (the last two user messages, so "do it like that" still matches)
  const recentAsk = body.messages.filter((m) => m.role === 'user').slice(-2).map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
  // long-term memory (agent/memory.ts): facts that fit this message and project, and earlier conversations.
  // Temporary chats and memory turned off bring none.
  const settings = getMemorySettings(deps.store, deps.owner);
  const useMemory = !deps.persona.incognito && settings.enabled;
  const recall = useMemory
    ? memoryContext(deps.store, deps.owner, { query: recentAsk, project: body.project?.name, conversationId: body.conversationId, budget: deps.persona.lite ? 'lite' : body.mode === 'voice' ? 'voice' : 'full' })
    : { memories: [], episodes: [], episodesText: '' };
  const facts = recall.memories;
  // lessons she taught herself (learn_lesson) always come along, so she keeps improving
  const memories = [...facts, ...deps.store.listLessons(deps.owner).filter((l) => !facts.some((m) => m.id === l.id))];
  const knowHow = knowHowFor(deps.store, deps.owner, recentAsk, { incognito: deps.persona.incognito });
  const memoryOpts = { recall: recall.episodesText, memoryOff: !deps.persona.incognito && !settings.enabled, project: body.project?.name };
  const system = buildAgentSystemPrompt(body.preferences, body.mode, { ...deps.persona, memories, knowHow, ...memoryOpts });
  const out: ProviderMessage[] = [{ role: 'system', content: system }];
  // the project this chat builds (agent/projects.ts): she carries on with the same code, design and deployment
  if (!deps.persona.incognito && body.mode !== 'voice') {
    try {
      const proj = resolveChatProject(deps.store, deps.owner, body.conversationId, body.project);
      out.push({ role: 'system', content: proj ? projectPrompt(proj) : NO_PROJECT_HINT });
    } catch {
      /* project memory is optional */
    }
  }
  if (summary) out.push({ role: 'system', content: `Summary of the earlier part of this conversation:\n${summary}` });
  out.push(...msgs);
  const fullSystem = deps.persona.lite
    ? (tools: string[]) => buildAgentSystemPrompt(body.preferences, body.mode, { ...deps.persona, lite: false, tools, memories, knowHow, ...memoryOpts })
    : undefined;
  return { messages: out, hasImages: base.hasImages, summarized, trimmed, memories, fullSystem };
}
