/**
 * Project memory: what Orin is building in each chat.
 *
 * A build project (an app, a site, a page...) remembers its stack, design, decisions, workspace
 * folder, where it is deployed and its open issues. Each chat is tied to at most one project; when
 * the user comes back to that chat (days later, on another device), the project's state comes
 * along in the system prompt so she keeps working on the same code instead of starting over.
 *
 * One small row per project in SQLite; the whole database is already mirrored to Firebase in
 * packed bundles (durable/sync.ts), so this adds no Firebase reads of its own and writes only
 * when something changed.
 */
import { randomUUID } from 'node:crypto';
import type { AgentStore } from './store.js';

export interface BuildProject {
  id: string;
  owner: string;
  name: string;
  kind: string;
  stack: string;
  design: string;
  workspace: string;
  deployUrl: string;
  decisions: string[];
  openIssues: string[];
  files: string[];
  conversations: string[];
  /** id of the app-side Project (Projects screen), when the chat is in one */
  appProjectId: string;
  createdAt: number;
  updatedAt: number;
}

const MAX_LIST = 25;
const MAX_CONV = 40;

type Db = { exec(s: string): void; prepare(s: string): { get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[]; run(...a: unknown[]): { changes: number | bigint } } };
const db = (st: AgentStore) => (st as unknown as { db: Db }).db;
const ready = new WeakSet<object>();

function ensure(st: AgentStore): Db {
  const d = db(st);
  if (!ready.has(d)) {
    d.exec(`CREATE TABLE IF NOT EXISTS build_projects (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS build_projects_owner ON build_projects(owner, updated_at);
    CREATE TABLE IF NOT EXISTS build_project_chats (
      owner TEXT NOT NULL, conversation_id TEXT NOT NULL, project_id TEXT NOT NULL, PRIMARY KEY (owner, conversation_id)
    );`);
    ready.add(d);
  }
  return d;
}

const acct = (owner: string) => owner.split('#')[0]!;
const clip = (s: unknown, n: number) => (typeof s === 'string' ? s.trim().slice(0, n) : '');

function parse(row: { data: string } | undefined): BuildProject | null {
  if (!row) return null;
  try {
    return JSON.parse(row.data) as BuildProject;
  } catch {
    return null;
  }
}

export function getProject(st: AgentStore, owner: string, id: string): BuildProject | null {
  return parse(ensure(st).prepare('SELECT data FROM build_projects WHERE owner = ? AND id = ?').get(acct(owner), id) as { data: string } | undefined);
}

export function listProjects(st: AgentStore, owner: string, limit = 50): BuildProject[] {
  return (ensure(st).prepare('SELECT data FROM build_projects WHERE owner = ? ORDER BY updated_at DESC LIMIT ?').all(acct(owner), limit) as { data: string }[])
    .map((r) => parse(r))
    .filter((p): p is BuildProject => !!p);
}

function save(st: AgentStore, p: BuildProject, prev?: BuildProject | null): BuildProject {
  const before = prev ? JSON.stringify({ ...prev, updatedAt: 0 }) : '';
  if (before && before === JSON.stringify({ ...p, updatedAt: 0 })) return prev!; // unchanged: no write
  p.updatedAt = Date.now();
  ensure(st)
    .prepare('INSERT INTO build_projects (id, owner, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at')
    .run(p.id, p.owner, JSON.stringify(p), p.updatedAt);
  return p;
}

export function projectForChat(st: AgentStore, owner: string, conversationId: string | null | undefined): BuildProject | null {
  if (!conversationId) return null;
  const r = ensure(st).prepare('SELECT project_id FROM build_project_chats WHERE owner = ? AND conversation_id = ?').get(acct(owner), conversationId) as { project_id?: string } | undefined;
  return r?.project_id ? getProject(st, owner, r.project_id) : null;
}

export function linkChat(st: AgentStore, owner: string, conversationId: string, projectId: string): BuildProject | null {
  const p = getProject(st, owner, projectId);
  if (!p) return null;
  const d = ensure(st);
  const cur = d.prepare('SELECT project_id FROM build_project_chats WHERE owner = ? AND conversation_id = ?').get(acct(owner), conversationId) as { project_id?: string } | undefined;
  if (cur?.project_id !== projectId) {
    d.prepare('INSERT INTO build_project_chats (owner, conversation_id, project_id) VALUES (?, ?, ?) ON CONFLICT(owner, conversation_id) DO UPDATE SET project_id = excluded.project_id').run(acct(owner), conversationId, projectId);
  }
  if (!p.conversations.includes(conversationId)) {
    const prev = { ...p, conversations: [...p.conversations] };
    p.conversations = [conversationId, ...p.conversations].slice(0, MAX_CONV);
    return save(st, p, prev);
  }
  return p;
}

export function unlinkChat(st: AgentStore, owner: string, conversationId: string): void {
  ensure(st).prepare('DELETE FROM build_project_chats WHERE owner = ? AND conversation_id = ?').run(acct(owner), conversationId);
}

export function createProject(st: AgentStore, owner: string, name: string, o: { conversationId?: string | null; appProjectId?: string; kind?: string } = {}): BuildProject {
  const now = Date.now();
  const p: BuildProject = {
    id: randomUUID(),
    owner: acct(owner),
    name: clip(name, 80) || 'Untitled project',
    kind: clip(o.kind, 40),
    stack: '',
    design: '',
    workspace: '',
    deployUrl: '',
    decisions: [],
    openIssues: [],
    files: [],
    conversations: [],
    appProjectId: clip(o.appProjectId, 80),
    createdAt: now,
    updatedAt: now,
  };
  save(st, p);
  if (o.conversationId) linkChat(st, owner, o.conversationId, p.id);
  return getProject(st, owner, p.id)!;
}

export function deleteProject(st: AgentStore, owner: string, id: string): boolean {
  const d = ensure(st);
  d.prepare('DELETE FROM build_project_chats WHERE owner = ? AND project_id = ?').run(acct(owner), id);
  return Number(d.prepare('DELETE FROM build_projects WHERE owner = ? AND id = ?').run(acct(owner), id).changes) > 0;
}

export interface ProjectPatch {
  name?: string;
  kind?: string;
  stack?: string;
  design?: string;
  workspace?: string;
  deployUrl?: string;
  addDecisions?: string[];
  addIssues?: string[];
  resolveIssues?: string[];
  addFiles?: string[];
}

export function updateProject(st: AgentStore, owner: string, id: string, patch: ProjectPatch): BuildProject | null {
  const prev = getProject(st, owner, id);
  if (!prev) return null;
  const p: BuildProject = JSON.parse(JSON.stringify(prev));
  if (patch.name) p.name = clip(patch.name, 80);
  if (patch.kind) p.kind = clip(patch.kind, 40);
  if (patch.stack) p.stack = clip(patch.stack, 300);
  if (patch.design) p.design = clip(patch.design, 600);
  if (patch.workspace) p.workspace = clip(patch.workspace, 200);
  if (patch.deployUrl) p.deployUrl = clip(patch.deployUrl, 300);
  const add = (list: string[], items: string[] | undefined, n: number) => {
    for (const raw of items ?? []) {
      const it = clip(raw, n);
      if (it && !list.some((x) => x.toLowerCase() === it.toLowerCase())) list.push(it);
    }
    return list.slice(-MAX_LIST);
  };
  p.decisions = add(p.decisions, patch.addDecisions, 240);
  p.files = add(p.files, patch.addFiles, 200);
  if (patch.resolveIssues?.length) {
    const gone = patch.resolveIssues.map((x) => x.toLowerCase().trim());
    p.openIssues = p.openIssues.filter((i) => !gone.some((g) => g && (i.toLowerCase().includes(g) || g.includes(i.toLowerCase()))));
  }
  p.openIssues = add(p.openIssues, patch.addIssues, 240);
  return save(st, p, prev);
}

/**
 * The project for this chat turn: the one linked to the chat, else the app-side Project the chat
 * is in (linked on first use), else none.
 */
export function resolveChatProject(st: AgentStore, owner: string, conversationId: string | null | undefined, appProject?: { id?: string; name: string } | null): BuildProject | null {
  const linked = projectForChat(st, owner, conversationId);
  if (linked) return linked;
  if (!appProject?.name) return null;
  const match = listProjects(st, owner, 200).find((p) => (appProject.id && p.appProjectId === appProject.id) || p.name.toLowerCase() === appProject.name.toLowerCase());
  const p = match ?? createProject(st, owner, appProject.name, { appProjectId: appProject.id });
  if (conversationId) return linkChat(st, owner, conversationId, p.id);
  return p;
}

const ago = (ms: number) => {
  const d = Math.floor((Date.now() - ms) / 86_400_000);
  return d <= 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`;
};

/** what she reads at the start of a turn in a chat tied to a project */
export function projectPrompt(p: BuildProject): string {
  const lines = [
    `Project in this chat: "${p.name}"${p.kind ? ` (${p.kind})` : ''}, last worked on ${ago(p.updatedAt)}. This chat is where you build it, so keep working on this same project: the same code, files, design and deployment. Do not start a new one or ask what they are building, unless the user clearly asks for something new (then call project_memory with action "new").`,
  ];
  if (p.stack) lines.push(`Stack: ${p.stack}`);
  if (p.workspace) lines.push(`Code lives in: ${p.workspace} (open and edit these files; do not re-create the project from scratch)`);
  if (p.design) lines.push(`Design: ${p.design}`);
  if (p.deployUrl) lines.push(`Live at: ${p.deployUrl} (redeploy there after changes)`);
  if (p.files.length) lines.push(`Files the user gave for it: ${p.files.slice(-8).join('; ')}`);
  if (p.decisions.length) lines.push(`Decisions so far:\n${p.decisions.slice(-12).map((d) => `- ${d}`).join('\n')}`);
  if (p.openIssues.length) lines.push(`Open issues:\n${p.openIssues.slice(-10).map((d) => `- ${d}`).join('\n')}`);
  lines.push('After you change, deploy or decide something, record it with project_memory (action "update"), and resolve the issues you fixed.');
  return lines.join('\n');
}

/** when the chat has no project yet: how to start one */
export const NO_PROJECT_HINT =
  'No project is tied to this chat yet. When the user asks you to build or change an app, site, page or other thing you will keep working on, first call project_memory with action "new" (a short name, its kind), so the next turns in this chat, even days later, carry on with it.';

/** Records what tool calls reveal: the workspace folder written to and the deploy URL (no model needed). */
export function noteProjectToolUse(st: AgentStore, owner: string, conversationId: string | null | undefined, tool: string, args: Record<string, unknown>, result: string): void {
  try {
    const p = projectForChat(st, owner, conversationId);
    if (!p) return;
    const patch: ProjectPatch = {};
    const path = typeof args.path === 'string' ? args.path : typeof args.dir === 'string' ? args.dir : typeof args.project === 'string' ? args.project : '';
    if (!p.workspace && path && /^(write_file|edit_file|sandbox_edit_file|scaffold_project|create_project|init_project)/.test(tool)) {
      const top = path.replace(/^\.?\/+/, '').split('/')[0] ?? '';
      if (top && !top.includes('.')) patch.workspace = top;
    }
    if (/deploy|publish/.test(tool)) {
      const url = /https?:\/\/[^\s)"'<>]+/.exec(result)?.[0];
      if (url) patch.deployUrl = url.replace(/[.,;]+$/, '');
    }
    if (Object.keys(patch).length) updateProject(st, owner, p.id, patch);
  } catch {
    /* best effort */
  }
}
