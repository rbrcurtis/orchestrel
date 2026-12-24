import { z } from 'zod';

// ── Entity schemas (unchanged) ─────────────────────────────────────────────

const sqliteBool = z.union([z.boolean(), z.number()]).transform((v) => !!v);

/**
 * Sentinel for project providerID/defaultModel/defaultThinkingLevel meaning
 * "follow the node's orcd default". Resolved to concrete values when a card is
 * created — cards, sessions, and orcd itself only ever see concrete values.
 */
export const DEFAULT_SENTINEL = '__default__';

export const THINKING_LEVELS = ['off', 'low', 'medium', 'high', 'adaptive'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const cardSchema = z.object({
  id: z.number(),
  title: z.string(),
  description: z.string(),
  column: z.enum(['backlog', 'ready', 'running', 'review', 'done', 'archive']),
  position: z.number(),
  projectId: z.number().nullable(),
  prUrl: z.string().nullable(),
  sessionId: z.string().nullable(),
  worktreeBranch: z.string().nullable(),
  sessionCwd: z.string().nullable().optional(),
  sandbox: sqliteBool,
  // Starred cards jump ahead of unstarred cards within the review and running
  // groups of the ferris wheel ranking (see app/lib/resolve-pin.ts).
  priority: sqliteBool,
  sourceBranch: z.enum(['HEAD', 'main', 'dev']).nullable(),
  model: z.string(),
  provider: z.string(),
  nodeName: z.string().default('local'),
  thinkingLevel: z.enum(THINKING_LEVELS),
  summarizeThreshold: z.number(),
  promptsSent: z.number(),
  sleepUntil: z.number().nullable().optional(),
  sleepPrompt: z.string().nullable().optional(),
  turnsCompleted: z.number(),
  contextTokens: z.number(),
  contextWindow: z.number(),
  pendingInitialFiles: z.array(z.lazy(() => fileRefSchema)).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const projectSchema = z.object({
  id: z.number(),
  name: z.string(),
  path: z.string(),
  setupCommands: z.string(),
  isGitRepo: sqliteBool,
  defaultBranch: z.enum(['HEAD', 'main', 'dev']).nullable(),
  defaultWorktree: sqliteBool,
  defaultSandbox: sqliteBool,
  defaultModel: z.string(),
  defaultThinkingLevel: z.enum([...THINKING_LEVELS, DEFAULT_SENTINEL]),
  defaultSummarizeThreshold: z.number(),
  providerID: z.string(),
  nodeName: z.string().default('local'),
  color: z.string(),
  archived: sqliteBool,
  createdAt: z.string(),
  userIds: z.array(z.number()).optional(),
});

export const userSchema = z.object({
  id: z.number(),
  email: z.string(),
  role: z.string(),
});

export type Card = z.infer<typeof cardSchema>;
export type Project = z.infer<typeof projectSchema>;
export type User = z.infer<typeof userSchema>;

// ── Column enum ────────────────────────────────────────────────────────────

export const columnEnum = z.enum(['backlog', 'ready', 'running', 'review', 'done', 'archive']);
export type Column = z.infer<typeof columnEnum>;

// ── Mutation input schemas (unchanged) ─────────────────────────────────────

export const cardCreateSchema = z.object({
  title: z.string(),
  description: z.string().optional(),
  column: columnEnum.optional(),
  projectId: z.number().nullable().optional(),
  model: z.string().optional(),
  provider: z.string().optional(),
  thinkingLevel: z.enum(THINKING_LEVELS).optional(),
  summarizeThreshold: z.number().min(0).max(1).optional(),
  worktreeBranch: z.string().nullable().optional(),
  sandbox: z.boolean().optional(),
  sourceBranch: z.enum(['HEAD', 'main', 'dev']).nullable().optional(),
  archiveOthers: z.boolean().optional(),
  pendingInitialFiles: z.array(z.lazy(() => fileRefSchema)).optional(),
});

export const cardUpdateSchema = z
  .object({ id: z.number(), position: z.number().optional(), priority: z.boolean().optional() })
  .merge(cardCreateSchema.partial());

export const projectCreateSchema = z.object({
  name: z.string(),
  path: z.string(),
  setupCommands: z.string().optional(),
  defaultBranch: z.enum(['HEAD', 'main', 'dev']).nullable().optional(),
  defaultWorktree: z.boolean().optional(),
  defaultSandbox: z.boolean().optional(),
  defaultModel: z.string().optional(),
  defaultThinkingLevel: z.enum([...THINKING_LEVELS, DEFAULT_SENTINEL]).optional(),
  defaultSummarizeThreshold: z.number().optional(),
  providerID: z.string().optional(),
  nodeName: z.string().optional(),
  color: z.string().optional(),
  archived: z.boolean().optional(),
});

export const projectUpdateSchema = z
  .object({ id: z.number(), userIds: z.array(z.number()).optional() })
  .merge(projectCreateSchema.partial());

// ── Provider config schema (unchanged) ─────────────────────────────────────

export const modelConfigSchema = z.object({
  label: z.string(),
  modelID: z.string(),
  contextWindow: z.number(),
  thinkingLevel: z.string().optional(),
  summarizeThreshold: z.number().optional(),
});

export const providerConfigSchema = z.object({
  label: z.string(),
  models: z.record(z.string(), modelConfigSchema),
});

export type ModelConfig = z.infer<typeof modelConfigSchema>;
export type ProviderConfig = z.infer<typeof providerConfigSchema>;
export type ProvidersMap = Record<string, ProviderConfig>;

// ── File ref schema (unchanged) ────────────────────────────────────────────

export const fileRefSchema = z.object({
  id: z.string(),
  name: z.string(),
  mimeType: z.string(),
  path: z.string(),
  size: z.number(),
});

export type FileRef = z.infer<typeof fileRefSchema>;

// ── Agent schemas (unchanged) ──────────────────────────────────────────────

export const agentSendSchema = z.object({
  cardId: z.number(),
  message: z.string(),
  files: z.array(fileRefSchema).optional(),
});

export const agentRewindSchema = z.object({
  cardId: z.number(),
  entryId: z.string().optional(),
  text: z.string().optional(),
  initial: z.boolean().optional(),
});

export const agentStatusSchema = z.object({
  cardId: z.number(),
  active: z.boolean(),
  status: z.enum(['starting', 'running', 'completed', 'errored', 'stopped']),
  sessionId: z.string().nullable(),
  promptsSent: z.number(),
  turnsCompleted: z.number(),
});

export type AgentStatus = z.infer<typeof agentStatusSchema>;

export const contextUpdateSchema = z.object({
  cardId: z.number(),
  contextTokens: z.number().nullable(),
  contextWindow: z.number(),
});

export type ContextUpdate = z.infer<typeof contextUpdateSchema>;

// ── Socket.IO Typed Events ─────────────────────────────────────────────────

/** Standard ack response — every mutation callback receives this shape */
export interface AckResponse<T = unknown> {
  data?: T;
  error?: string;
}

/** A remote execution node and the provider/model capabilities it advertises. */
export interface NodeInfo {
  name: string;
  connected: boolean;
  providers: Record<string, ProviderConfig>; // empty when offline
  defaults?: { provider: string; model: string; thinkingLevel?: string };
}

/**
 * A node's raw provider definitions, as written in its config file. Values keep
 * `${ENV_VAR}` templates unresolved: the parsed config substitutes them, and
 * writing that resolved shape back would turn a template into a plaintext key.
 * Admin-only — it carries API keys.
 */
export interface NodeProviderConfig {
  nodeName: string;
  configPath: string;
  providers: Record<string, Record<string, unknown>>;
  defaultProvider: string;
  defaultModel: string;
}

/** A node's answer to a provider reachability probe (no provider-specific calls). */
export interface ProviderTestResult {
  ok: boolean;
  detail: string;
}

/** Sync payload pushed after subscribe */
export interface SyncPayload {
  cards: Card[];
  projects: Project[];
  nodes: NodeInfo[];
  user?: User;
  users?: User[];
}

/** Page result payload */
export interface PageResult {
  column: Column;
  cards: Card[];
  nextCursor?: number;
  total: number;
}

/** Client → Server events */
export interface ClientToServerEvents {
  // Subscription control (with ack for sync payload)
  subscribe: (columns: Column[], ack: (res: AckResponse<SyncPayload>) => void) => void;
  page: (data: { column: Column; cursor?: number; limit: number }, ack: (res: AckResponse<PageResult>) => void) => void;
  search: (data: { query: string }, ack: (res: AckResponse<{ cards: Card[]; total: number }>) => void) => void;

  // Card mutations
  'card:create': (data: z.infer<typeof cardCreateSchema>, ack: (res: AckResponse<Card>) => void) => void;
  'card:update': (data: z.infer<typeof cardUpdateSchema>, ack: (res: AckResponse<Card>) => void) => void;
  'card:delete': (data: { id: number }, ack: (res: AckResponse) => void) => void;
  'card:generateTitle': (data: { id: number }, ack: (res: AckResponse<Card>) => void) => void;
  'card:suggestTitle': (data: { description: string }, ack: (res: AckResponse<string>) => void) => void;

  // Project mutations
  'project:create': (data: z.infer<typeof projectCreateSchema>, ack: (res: AckResponse<Project>) => void) => void;
  'project:update': (data: z.infer<typeof projectUpdateSchema>, ack: (res: AckResponse<Project>) => void) => void;
  'project:delete': (data: { id: number }, ack: (res: AckResponse) => void) => void;
  'project:browse': (data: { path: string }, ack: (res: AckResponse<unknown>) => void) => void;
  'project:mkdir': (data: { path: string }, ack: (res: AckResponse<{ success: boolean }>) => void) => void;

  // Agent mutations
  'agent:send': (data: z.infer<typeof agentSendSchema>, ack: (res: AckResponse) => void) => void;
  'agent:compact': (data: { cardId: number }, ack: (res: AckResponse) => void) => void;
  'agent:stop': (data: { cardId: number }, ack: (res: AckResponse) => void) => void;
  'agent:rewind': (data: z.infer<typeof agentRewindSchema>, ack: (res: AckResponse) => void) => void;
  'agent:status': (data: { cardId: number }, ack: (res: AckResponse) => void) => void;
  // A card that leaves running and review stops streaming. The client leaves the card's
  // room so the server drops its bus listeners and stops sending its messages; the
  // transcript is fetched again when a view opens the card.
  'session:unsubscribe': (data: { cardId: number }, ack: (res: AckResponse) => void) => void;

  // Session
  'session:transcript': (
    data: { cardId: number; cursor?: import('./transcript-sync').TranscriptCursor },
    ack: (res: AckResponse<import('./orcd-protocol').TranscriptReply>) => void,
  ) => void;
  'session:history-page': (
    data: { cardId: number; page: import('./transcript-history').TranscriptHistoryRequest },
    ack: (res: AckResponse<import('./transcript-history').TranscriptHistoryPage>) => void,
  ) => void;
  'session:load': (
    data: { cardId: number; sessionId?: string },
    ack: (res: AckResponse<{ messages: unknown[] }>) => void,
  ) => void;
  'session:set-model': (
    data: { cardId: number; provider: string; model: string },
    ack: (res: AckResponse) => void,
  ) => void;

  // Node provider config. Admin-only: reading it exposes provider API keys, and
  // writing it rewrites the config file a node boots from.
  'providers:get': (data: { nodeName: string }, ack: (res: AckResponse<NodeProviderConfig>) => void) => void;
  'providers:save': (
    data: {
      nodeName: string;
      providers: Record<string, Record<string, unknown>>;
      defaultProvider: string;
      defaultModel: string;
    },
    ack: (res: AckResponse) => void,
  ) => void;
  'providers:test': (
    data: { nodeName: string; baseUrl: string },
    ack: (res: AckResponse<ProviderTestResult>) => void,
  ) => void;
}

/** Server → Client push events */
export interface ServerToClientEvents {
  sync: (data: SyncPayload) => void;
  'card:updated': (data: Card) => void;
  'card:deleted': (data: { id: number }) => void;
  'project:updated': (data: Project) => void;
  'project:deleted': (data: { id: number }) => void;
  'session:message': (data: { cardId: number; message: unknown }) => void;
  'agent:status': (data: AgentStatus) => void;
  'context:updated': (data: ContextUpdate) => void;
  /** Nodes re-advertised their capabilities (a provider save, or a reconnect). */
  'nodes:updated': (data: NodeInfo[]) => void;
}

/** Server-side socket.data shape */
export interface SocketData {
  identity: { id: number; email: string; role: string };
}
