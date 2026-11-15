import type { ChatProvider } from '../ai/types.js';
import { completeText } from '../ai/types.js';
import { pickKnowHow, saveKnowHow } from './knowledge.js';
import type { AgentStore } from './store.js';

/**
 * Procedure notes (idea from n8n's Nod, Apache-2.0, https://github.com/n8n-io/nod): after a background
 * task that worked through a website finishes, Orin writes down how she did it as a how_to know-how
 * ("To renew a library book on example.org: ..."). Next time a matching job comes up, pickKnowHow
 * already puts it in front of her. When a saved procedure no longer fit (steps failed because the site
 * changed) and she found another way, the same note is rewritten under the same title, so it is fixed
 * rather than duplicated. Uses one short model call, only for tasks that really used a browser.
 */

export interface TraceStep {
  name: string;
  ok: boolean;
  summary: string;
  args: string;
}

const BROWSER = /^(sandbox_browser|browser_open|browser_click|browser_submit)$/;

export function worthWriting(trace: TraceStep[] | undefined): boolean {
  if (!trace?.length) return false;
  const web = trace.filter((t) => BROWSER.test(t.name));
  return web.length >= 3 && web.some((t) => t.ok);
}

function hostsOf(trace: TraceStep[]): string[] {
  const out = new Set<string>();
  for (const t of trace) {
    const m = t.args.match(/https?:\/\/([a-z0-9.-]+)/i);
    if (m) out.add(m[1]!.toLowerCase().replace(/^www\./, ''));
  }
  return [...out].slice(0, 4);
}

const SECRETISH = /password|passcode|\bcvc\b|\bcvv\b|token|api[_ -]?key|\b(?:\d[ -]?){13,19}\b/i;

export function stepsText(trace: TraceStep[]): string {
  return trace
    .filter((t) => BROWSER.test(t.name) || /^(web_search|fetch_page|vault_|ask_)/.test(t.name))
    .slice(0, 60)
    .map((t, i) => {
      const args = SECRETISH.test(t.args) ? '(details hidden)' : t.args.replace(/"(text|value)":"[^"]{40,}"/g, '"$1":"..."');
      return `${i + 1}. ${t.name} ${args} -> ${t.ok ? 'ok' : 'FAILED'}: ${t.summary}`;
    })
    .join('\n');
}

const PROMPT = [
  'You write procedure notes for a personal assistant: short, reusable steps for doing the same kind of job on the same website next time.',
  'From the job and the steps it took (failed steps included), write the working way to do it: the site, where to go, what to click or fill, what to look out for. Leave out dead ends unless they warn about something. Never include passwords, codes, card numbers or personal data; say "the saved login" instead.',
  'If an EXISTING NOTE is given and the steps show it is out of date (the site changed, a step failed and another way worked), rewrite it. If it is still right, reply SKIP. If the job is one-off and nothing is reusable, reply SKIP.',
  'Otherwise reply in exactly this form:\nTITLE: <To ... on site>\nAPPLIES: <comma-separated keywords incl. the site>\nSTEPS:\n1. ...',
].join('\n');

export function parseProcedure(raw: string): { title: string; appliesTo: string; body: string } | null {
  if (/^\s*SKIP\b/i.test(raw)) return null;
  const title = raw.match(/TITLE:\s*(.+)/i)?.[1]?.trim();
  const applies = raw.match(/APPLIES:\s*(.+)/i)?.[1]?.trim() ?? '';
  const steps = raw.split(/STEPS:\s*/i)[1]?.trim();
  if (!title || !steps || steps.length < 20) return null;
  if (SECRETISH.test(steps)) return null;
  return { title: title.slice(0, 120), appliesTo: applies.slice(0, 200), body: steps.slice(0, 3500) };
}

/** Best effort, after the result is already delivered. Returns the saved note's title, or null. */
export async function writeProcedure(
  store: AgentStore,
  owner: string,
  llm: { provider: ChatProvider; model: string },
  job: { title: string; prompt: string; trace: TraceStep[] },
): Promise<{ title: string; updated: boolean } | null> {
  if (!worthWriting(job.trace)) return null;
  const hosts = hostsOf(job.trace);
  const existing = pickKnowHow(store, owner, `${job.title} ${job.prompt} ${hosts.join(' ')}`, { mark: false }).references.find((k) => k.kind === 'how_to');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30_000);
  try {
    const raw = await completeText(llm.provider, {
      model: llm.model,
      temperature: 0.2,
      maxOutputTokens: 1200,
      signal: ctrl.signal,
      fast: true,
      messages: [
        { role: 'system', content: PROMPT },
        {
          role: 'user',
          content: `JOB: ${job.title}\n${job.prompt.slice(0, 800)}\n\nSITES: ${hosts.join(', ') || 'unknown'}\n\nSTEPS TAKEN:\n${stepsText(job.trace)}${existing ? `\n\nEXISTING NOTE "${existing.title}":\n${existing.body}` : ''}`,
        },
      ],
    });
    const p = parseProcedure(raw);
    if (!p) return null;
    // a rewrite keeps the old title, so the note is fixed in place instead of duplicated
    const title = existing ? existing.title : p.title;
    const appliesTo = [p.appliesTo, ...hosts].filter(Boolean).join(', ');
    const { item, updated } = saveKnowHow(store, owner, { kind: 'how_to', title, body: p.body, appliesTo, source: 'self' });
    return { title: item.title, updated };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
