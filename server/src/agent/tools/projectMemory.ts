import { z } from 'zod';
import { createProject, getProject, linkChat, listProjects, projectForChat, projectPrompt, updateProject } from '../projects.js';
import { defineTool } from './types.js';

const list = z.array(z.string().max(300)).max(12).optional();

export const projectMemoryTool = defineTool({
  name: 'project_memory',
  description:
    'Remembers what you are building in this chat, so you carry on with the same project later, even days later or on another device. ' +
    'action "get": the project tied to this chat. "new": start a project for this chat (name, kind such as "mobile app" or "landing page"). ' +
    '"update": record its stack, design, workspace folder, deploy URL, decisions, open issues (and resolve fixed ones). ' +
    '"list": all projects. "switch": tie this chat to another existing project (id).',
  schema: z.object({
    action: z.enum(['get', 'new', 'update', 'list', 'switch']),
    id: z.string().max(80).optional(),
    name: z.string().max(80).optional(),
    kind: z.string().max(40).optional(),
    stack: z.string().max(300).optional(),
    design: z.string().max(600).optional(),
    workspace: z.string().max(200).optional(),
    deploy_url: z.string().max(300).optional(),
    decisions: list,
    open_issues: list,
    resolved_issues: list,
    files: list,
  }),
  writes: true,
  label: (a) => (a.action === 'get' || a.action === 'list' ? 'Checking the project' : 'Updating the project'),
  handler: async (a, ctx) => {
    const st = ctx.services.store;
    const conv = ctx.conversationId ?? null;
    if (a.action === 'list') {
      const ps = listProjects(st, ctx.owner, 30);
      return { content: ps.length ? ps.map((p) => `${p.id}: ${p.name}${p.kind ? ` (${p.kind})` : ''}${p.deployUrl ? `, live at ${p.deployUrl}` : ''}`).join('\n') : 'No projects yet.', summary: `${ps.length} projects` };
    }
    if (a.action === 'new') {
      if (!a.name) return { content: 'Give the project a short name.', ok: false };
      const p = createProject(st, ctx.owner, a.name, { conversationId: conv, kind: a.kind });
      const up = updateProject(st, ctx.owner, p.id, { stack: a.stack, design: a.design, workspace: a.workspace, deployUrl: a.deploy_url, addDecisions: a.decisions, addIssues: a.open_issues, addFiles: a.files }) ?? p;
      return { content: `Started project "${up.name}" (${up.id})${conv ? ' and tied it to this chat' : ''}.\n${projectPrompt(up)}`, summary: `Project: ${up.name}` };
    }
    if (a.action === 'switch') {
      if (!a.id || !conv) return { content: 'Need a project id, in a chat.', ok: false };
      const p = linkChat(st, ctx.owner, conv, a.id);
      return p ? { content: `This chat now works on "${p.name}".\n${projectPrompt(p)}`, summary: `Switched to ${p.name}` } : { content: 'No project with that id.', ok: false };
    }
    const cur = a.id ? getProject(st, ctx.owner, a.id) : projectForChat(st, ctx.owner, conv);
    if (!cur) return { content: 'No project is tied to this chat. Use action "new" to start one, or "list" and "switch".', ok: a.action === 'get' };
    if (a.action === 'get') return { content: projectPrompt(cur), summary: cur.name };
    const up = updateProject(st, ctx.owner, cur.id, {
      name: a.name,
      kind: a.kind,
      stack: a.stack,
      design: a.design,
      workspace: a.workspace,
      deployUrl: a.deploy_url,
      addDecisions: a.decisions,
      addIssues: a.open_issues,
      resolveIssues: a.resolved_issues,
      addFiles: a.files,
    })!;
    return { content: `Saved.\n${projectPrompt(up)}`, summary: `Project updated: ${up.name}` };
  },
});
