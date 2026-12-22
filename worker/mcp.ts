import { logError } from './errors.js';
import * as Y from 'yjs';
import { requirePage, visibleProjects } from './access.js';
import { avatarUrl, requireUser, type User } from './auth.js';
import type { Env } from './env.js';
import { HttpError, json, newId, randomToken, readJson, sha256Hex, str } from './http.js';
import { fragmentText } from './page-room.js';
import * as pages from './pages.js';
import { exportRoom } from './rooms.js';

const PROTOCOL_VERSION = '2025-11-25';

interface McpAuth {
  user: User;
  tokenId: string;
}

interface McpRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

const tools = [
  {
    name: 'list_workspaces',
    description: 'List workspaces available to the authenticated Cloud Doc user.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_articles',
    description: 'List articles in a workspace the authenticated user can access.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: 'Cloud Doc workspace ID.' },
        query: { type: 'string', description: 'Optional title filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['workspaceId'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_workspace',
    description: 'Search article text, titles, comments, and discussions visible to the authenticated user.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: 'Cloud Doc workspace ID.' },
        query: { type: 'string', description: 'Words to search for.' },
        source: { type: 'string', enum: ['all', 'pages', 'comments', 'titles'] },
      },
      required: ['workspaceId', 'query'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_article',
    description: 'Read the current text of an article the authenticated user can access.',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string', description: 'Cloud Doc page ID.' },
        maxChars: { type: 'integer', minimum: 1, maximum: 50000 },
      },
      required: ['pageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_comments',
    description: 'Read visible discussion threads and passage notes on an article.',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string', description: 'Cloud Doc page ID.' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['pageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_article',
    description: 'Edit an article you can edit. Set its title and/or append a new plain-text paragraph; existing content is preserved.',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string', description: 'Cloud Doc page ID.' },
        title: { type: 'string', maxLength: 200 },
        appendContent: { type: 'string', maxLength: 5000, description: 'Plain text appended as a new paragraph.' },
      },
      required: ['pageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'add_comment',
    description: 'Start a public discussion or add a public passage note on an article you can comment on.',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string', description: 'Cloud Doc page ID.' },
        body: { type: 'string', maxLength: 5000 },
        quote: { type: 'string', maxLength: 500, description: 'Optional passage for an anchored note.' },
        threadId: { type: 'string', description: 'Existing thread ID when replying.' },
      },
      required: ['pageId', 'body'],
      additionalProperties: false,
    },
  },
] as const;

const rpcError = (id: unknown, code: number, message: string) =>
  json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const toolResult = (value: unknown) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
});
const toolError = (message: string) => ({
  content: [{ type: 'text', text: message }],
  isError: true,
});

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'tool arguments must be an object');
  return value as Record<string, unknown>;
}

function requiredString(args: Record<string, unknown>, key: string, max = 200): string {
  return str(args[key], key, max);
}

function boundedInteger(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > max) {
    throw new HttpError(400, `value must be an integer from 1 to ${max}`);
  }
  return value as number;
}

async function callTool(env: Env, user: User, name: string, rawArgs: unknown): Promise<unknown> {
  const args = object(rawArgs ?? {});
  if (name === 'list_workspaces') {
    const { results } = await env.DB.prepare(
      `SELECT w.id, w.name, wm.role FROM workspaces w
       JOIN workspace_members wm ON wm.workspace_id = w.id
       WHERE wm.user_id = ? ORDER BY w.created_at`
    ).bind(user.id).all<{ id: string; name: string; role: string }>();
    return results;
  }
  if (name === 'list_articles') {
    const workspaceId = requiredString(args, 'workspaceId', 80);
    const query = typeof args.query === 'string' ? args.query.trim().slice(0, 100) : '';
    const limit = boundedInteger(args.limit, 50, 100);
    const projects = (await visibleProjects(env, user, workspaceId)).map((project) => project.id);
    if (!projects.length) return [];
    const titleFilter = query.replace(/[\\%_]/g, (char) => `\\${char}`);
    const { results } = await env.DB.prepare(
      `SELECT id, project_id, parent_id, title, icon, updated_at FROM pages
       WHERE project_id IN (SELECT value FROM json_each(?1))
         AND (?2 = '' OR title LIKE ?3 ESCAPE '\\')
       ORDER BY updated_at DESC LIMIT ?4`
    ).bind(JSON.stringify(projects), titleFilter, `%${titleFilter}%`, limit)
      .all<{ id: string; project_id: string; parent_id: string | null; title: string; icon: string; updated_at: number }>();
    return results;
  }
  if (name === 'search_workspace') {
    const workspaceId = requiredString(args, 'workspaceId', 80);
    const query = requiredString(args, 'query', 200);
    const source = args.source ?? 'all';
    if (source !== 'all' && source !== 'pages' && source !== 'comments' && source !== 'titles') {
      throw new HttpError(400, 'source must be all, pages, comments, or titles');
    }
    const response = await pages.search(env, user, workspaceId, query, source);
    if (!response.ok) throw new HttpError(response.status, ((await response.json()) as { error?: string }).error ?? 'search failed');
    return response.json();
  }
  if (name === 'read_article') {
    const pageId = requiredString(args, 'pageId', 80);
    const maxChars = boundedInteger(args.maxChars, 20000, 50000);
    const access = await requirePage(new Request('https://mcp.local/'), env, user, pageId, 'viewer');
    const bytes = await exportRoom(env, pageId);
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, bytes);
      const content = fragmentText(doc.getXmlFragment('document-store'));
      return {
        id: pageId,
        title: String(doc.getMap('meta').get('title') ?? access.page.title),
        content: content.slice(0, maxChars),
        truncated: content.length > maxChars,
      };
    } finally {
      doc.destroy();
    }
  }
  if (name === 'read_comments') {
    const pageId = requiredString(args, 'pageId', 80);
    const limit = boundedInteger(args.limit, 50, 100);
    await requirePage(new Request('https://mcp.local/'), env, user, pageId, 'viewer');
    const { results } = await env.DB.prepare(
      `SELECT id, thread_id, parent_id, author_name, quote, body, created_at, edited_at,
              resolved_at, resolved_by_name
       FROM comments
       WHERE page_id = ?
         AND (visibility = 'public' OR author_id = ?
              OR (visibility = 'mentioned' AND instr(visible_to_json, '"' || ? || '"') > 0))
       ORDER BY created_at LIMIT ?`
    ).bind(pageId, user.id, user.id, limit)
      .all<{ id: string; thread_id: string; parent_id: string | null; author_name: string; quote: string | null; body: string; created_at: number; edited_at: number | null; resolved_at: number | null; resolved_by_name: string | null }>();
    return results;
  }
  if (name === 'edit_article') {
    const pageId = requiredString(args, 'pageId', 80);
    if (args.title !== undefined && typeof args.title !== 'string') throw new HttpError(400, 'title must be text');
    if (args.appendContent !== undefined && typeof args.appendContent !== 'string') throw new HttpError(400, 'appendContent must be text');
    const response = await pages.editArticle(env, user, pageId, {
      ...(args.title !== undefined ? { title: args.title } : {}),
      ...(args.appendContent !== undefined ? { appendContent: args.appendContent } : {}),
    });
    return response.json();
  }
  if (name === 'add_comment') {
    const pageId = requiredString(args, 'pageId', 80);
    const body = requiredString(args, 'body', 5000);
    if (args.quote !== undefined && typeof args.quote !== 'string') throw new HttpError(400, 'quote must be text');
    if (args.threadId !== undefined && typeof args.threadId !== 'string') throw new HttpError(400, 'threadId must be text');
    const request = new Request('https://mcp.local/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        body,
        ...(args.quote !== undefined ? { quote: args.quote } : {}),
        ...(args.threadId !== undefined ? { threadId: args.threadId } : {}),
      }),
    });
    const response = await pages.addComment(request, env, user, pageId);
    if (!response.ok) {
      const result = await response.json() as { error?: string };
      throw new HttpError(response.status, result.error ?? 'comment could not be added');
    }
    return response.json();
  }
  throw new HttpError(404, `unknown tool: ${name}`);
}

export async function resolveMcpToken(req: Request, env: Env): Promise<McpAuth | null> {
  const authorization = req.headers.get('authorization') ?? '';
  const match = /^Bearer (cdm_[A-Za-z0-9_-]{40,64})$/.exec(authorization);
  if (!match) return null;
  const hash = await sha256Hex(match[1]!);
  const row = await env.DB.prepare(
    `SELECT t.id AS token_id, u.id, u.email, u.name, u.role, u.avatar_at
     FROM mcp_tokens t JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = ? AND u.disabled = 0`
  ).bind(hash).first<{ token_id: string; avatar_at: number } & Omit<User, 'avatar'>>();
  return row ? { user: { id: row.id, email: row.email, name: row.name, role: row.role, avatar: avatarUrl(row.id, row.avatar_at) }, tokenId: row.token_id } : null;
}

export async function listTokens(env: Env, user: User | null): Promise<Response> {
  const owner = requireUser(user);
  const { results } = await env.DB.prepare(
    'SELECT id, name, created_at, last_used_at FROM mcp_tokens WHERE user_id = ? ORDER BY created_at DESC'
  ).bind(owner.id).all();
  return json(results);
}

export async function createToken(req: Request, env: Env, user: User | null): Promise<Response> {
  const owner = requireUser(user);
  const body = await readJson<{ name?: unknown }>(req);
  const name = str(body.name, 'name', 80);
  const token = `cdm_${randomToken(32)}`;
  const id = newId();
  const createdAt = Date.now();
  await env.DB.prepare(
    'INSERT INTO mcp_tokens (id, user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)'
  ).bind(id, owner.id, name, await sha256Hex(token), createdAt).run();
  return json({ id, name, token, created_at: createdAt, last_used_at: null }, 201);
}

export async function revokeToken(env: Env, user: User | null, id: string): Promise<Response> {
  const owner = requireUser(user);
  const result = await env.DB.prepare('DELETE FROM mcp_tokens WHERE id = ? AND user_id = ?').bind(id, owner.id).run();
  if (!result.meta.changes) throw new HttpError(404, 'no such MCP token');
  return new Response(null, { status: 204 });
}

export async function handleMcp(req: Request, env: Env, user: User | null, tokenId: string | null): Promise<Response> {
  if (!user || !tokenId) return json({ error: 'a valid bearer token is required' }, 401, { 'www-authenticate': 'Bearer' });
  if (req.method !== 'POST') return json({ error: 'use POST for MCP requests' }, 405, { allow: 'POST' });
  const origin = req.headers.get('origin');
  if (origin) {
    try {
      if (new URL(origin).origin !== new URL(req.url).origin) return json({ error: 'origin not allowed' }, 403);
    } catch {
      return json({ error: 'origin not allowed' }, 403);
    }
  }
  if (!(req.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
    return json({ error: 'content-type must be application/json' }, 415);
  }
  const accept = req.headers.get('accept');
  if (accept && !accept.split(',').some((value) => value.trim().startsWith('application/json'))) {
    return json({ error: 'accept must include application/json' }, 406);
  }
  let message: McpRequest;
  try {
    message = await req.json() as McpRequest;
  } catch {
    return rpcError(null, -32700, 'Parse error');
  }
  if (!message || Array.isArray(message) || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return rpcError(message?.id, -32600, 'Invalid Request');
  }
  if (message.id === undefined && message.method.startsWith('notifications/')) {
    return new Response(null, { status: 202 });
  }
  if (message.id === undefined || message.id === null || (typeof message.id !== 'string' && typeof message.id !== 'number')) {
    return rpcError(null, -32600, 'Invalid Request');
  }
  if (message.method === 'initialize') {
    let params: Record<string, unknown>;
    try {
      params = object(message.params ?? {});
    } catch {
      return rpcError(message.id, -32602, 'Invalid params');
    }
    const requested = params.protocolVersion;
    return json({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: requested === PROTOCOL_VERSION ? requested : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'cloud-doc', version: '1.0.0' },
      },
    }, 200, { 'mcp-protocol-version': PROTOCOL_VERSION });
  }
  if (message.method === 'ping') return json({ jsonrpc: '2.0', id: message.id, result: {} });
  if (message.method === 'tools/list') {
    return json({ jsonrpc: '2.0', id: message.id, result: { tools } }, 200, { 'mcp-protocol-version': PROTOCOL_VERSION });
  }
  if (message.method === 'tools/call') {
    try {
      const params = object(message.params);
      const name = requiredString(params, 'name', 100);
      const result = await callTool(env, user, name, params.arguments);
      const now = Date.now();
      await env.DB.prepare('UPDATE mcp_tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)')
        .bind(now, tokenId, now - 5 * 60_000)
        .run();
      return json({ jsonrpc: '2.0', id: message.id, result: toolResult(result) }, 200, { 'mcp-protocol-version': PROTOCOL_VERSION });
    } catch (error) {
      const messageText = error instanceof HttpError ? error.message : 'tool call failed';
      if (!(error instanceof HttpError)) logError(env, 'request', 'MCP tool failed', error);
      return json({ jsonrpc: '2.0', id: message.id, result: toolError(messageText) }, 200, { 'mcp-protocol-version': PROTOCOL_VERSION });
    }
  }
  return rpcError(message.id, -32601, 'Method not found');
}
