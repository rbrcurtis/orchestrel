/* oxlint-disable orchestrel/log-before-early-return -- pure config loader */
import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { parse as parseYaml } from 'yaml';
import { resolveSubagentTarget, type ProviderAliases } from './subagent-policy';

export interface OpenRouterRouting {
  order?: string[];
  only?: string[];
  ignore?: string[];
  quantizations?: string[];
  sort?: string;
  allow_fallbacks?: boolean;
  require_parameters?: boolean;
  data_collection?: 'allow' | 'deny';
  zdr?: boolean;
}

export interface ModelDef {
  label: string;
  modelID: string;
  contextWindow: number;
  /** Default thinking level (off|low|medium|high|adaptive) applied when this model is selected on a card. */
  thinkingLevel?: string;
  /** Default compaction threshold (0-1) applied when this model is selected on a card. */
  summarizeThreshold?: number;
  /** Provider routing sent on every request for models served through OpenRouter. */
  openRouterRouting?: OpenRouterRouting;
}

export type ProviderType = 'anthropic' | 'bedrock' | 'google' | 'openai';

function parseHeaders(
  providerId: string,
  raw: unknown,
  env: Record<string, string | undefined>,
): Record<string, string> {
  if (typeof raw !== 'object' || raw == null || Array.isArray(raw)) {
    throw new Error(`config: provider "${providerId}" headers must be a map of header names to values`);
  }
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).map(([name, value]) => [
      name,
      resolveEnvVars(String(value), env),
    ]),
  );
}

function parseOpenRouterRouting(
  providerId: string,
  alias: string,
  raw: unknown,
): OpenRouterRouting | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== 'object') {
    throw new Error(`config: provider "${providerId}" model "${alias}" openRouterRouting must be a map`);
  }
  const r = raw as Record<string, unknown>;
  const where = `config: provider "${providerId}" model "${alias}" openRouterRouting`;
  const strings = (key: string): string[] | undefined => {
    const value = r[key];
    if (value == null) return undefined;
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
      throw new Error(`${where}.${key} must be a list of strings`);
    }
    return value.map(String);
  };
  const bool = (key: string): boolean | undefined => {
    const value = r[key];
    if (value == null) return undefined;
    if (typeof value !== 'boolean') throw new Error(`${where}.${key} must be true or false`);
    return value;
  };
  const order = strings('order');
  const only = strings('only');
  const ignore = strings('ignore');
  const quantizations = strings('quantizations');
  const allowFallbacks = bool('allow_fallbacks');
  const requireParameters = bool('require_parameters');
  const zdr = bool('zdr');
  const sort = r.sort;
  if (sort != null && typeof sort !== 'string') {
    throw new Error(`${where}.sort must be "price", "throughput" or "latency"`);
  }
  const dataCollection = r.data_collection;
  if (dataCollection != null && dataCollection !== 'allow' && dataCollection !== 'deny') {
    throw new Error(`${where}.data_collection must be "allow" or "deny"`);
  }
  return {
    ...(order ? { order } : {}),
    ...(only ? { only } : {}),
    ...(ignore ? { ignore } : {}),
    ...(quantizations ? { quantizations } : {}),
    ...(sort != null ? { sort: String(sort) } : {}),
    ...(allowFallbacks != null ? { allow_fallbacks: allowFallbacks } : {}),
    ...(requireParameters != null ? { require_parameters: requireParameters } : {}),
    ...(dataCollection != null ? { data_collection: dataCollection } : {}),
    ...(zdr != null ? { zdr } : {}),
  };
}

export interface ProviderDef {
  type?: ProviderType;
  label?: string;
  baseUrl?: string;
  apiKey?: string;
  authToken?: string;
  oauth?: string;
  region?: string;
  profile?: string;
  /** Extra request headers sent with every call to this provider. */
  headers?: Record<string, string>;
  models: Record<string, ModelDef>;
  /** Runtime subagent model tiers, resolved by the Orchestrel policy extension. */
  aliases?: ProviderAliases;
  /** Granular runtime subagent agent → model key overrides (e.g. `Explore: haiku`). */
  agents?: Record<string, string>;
}

export interface MemoryProjectConfig {
  match: string[];
  apiUrl: string;
  apiKey: string;
  project: string;
}

/**
 * Per-user preference files. Preferences are personal and cross-project:
 * the maintainer writes one file per user (data/preferences/<email>.md by
 * default) so a user's preferences apply to every project on the node.
 * Absent = preference learning is disabled.
 */
export interface MemoryPreferencesConfig {
  /** Directory holding one preference file per user. Defaults to data/preferences. */
  dir?: string;
  /** Days after which a preference not re-observed is dropped by the updater. Defaults to 30. */
  stalenessDays?: number;
  /** Hard token budget for the file body. Enforced post-run. Defaults to 2000. */
  maxTokens?: number;
}

export interface MemoryConfig {
  mode: 'stage' | 'write';
  maxTurns: number;
  excerptTokens: number;
  stageDir: string;
  settleMs: number;
  windowDays: number;
  telegram?: { botToken: string; chatId: string };
  projects: Record<string, MemoryProjectConfig>;
  /** Canonical per-user preference project. Absent = preference learning disabled. */
  preferences?: MemoryPreferencesConfig;
}

export interface OrchestrelConfig {
  listen: { host: string; port: number };
  authToken: string;
  name: string;
  defaultProvider: string;
  defaultModel: string;
  defaultThinkingLevel?: string;
  defaultCwd?: string;
  /** User whose preference file sessions without a human author (auto-start, sleep
   * wake, warm) get. An email, matching data/preferences/<email>.md. */
  defaultUser?: string;
  ringBufferSize: number;
  providers: Record<string, ProviderDef>;
  memory?: MemoryConfig;
  sleepResolver?: SleepResolverConfig;
  /**
   * This node runs orcd's scheduled maintainer jobs (memory daily + weekly merge,
   * preferences daily). Set it on exactly one node — the box that owns
   * orchestrel.db — because the jobs write one database. Absent = this node does
   * not run them.
   */
  maintainers?: boolean;
}

/**
 * Model that names the time for the /sleep app command (see
 * server/services/sleep.ts). Names a provider + model alias from this file so
 * the API url, key and model id stay in one place; the baseUrl is used with the
 * OpenAI-compatible chat completions path.
 */
export interface SleepResolverConfig {
  provider: string;
  model: string;
}

/** Replace `${VAR}` with values from env. Unset vars become empty string. */
export function resolveEnvVars(str: string, env: Record<string, string | undefined>): string {
  return str.replace(/\$\{(\w+)\}/g, (_, name: string) => env[name] ?? '');
}

export function parseConfig(yamlStr: string, env: Record<string, string | undefined>): OrchestrelConfig {
  const raw = parseYaml(yamlStr) as Record<string, unknown>;

  if (!raw.providers || typeof raw.providers !== 'object') {
    throw new Error('config: "providers" section is required');
  }

  const providers: Record<string, ProviderDef> = {};
  for (const [id, p] of Object.entries(raw.providers as Record<string, Record<string, unknown>>)) {
    if (!p.models || typeof p.models !== 'object') {
      throw new Error(`config: provider "${id}" requires a models map`);
    }

    const models: Record<string, ModelDef> = {};
    for (const [alias, m] of Object.entries(p.models as Record<string, Record<string, unknown>>)) {
      if (!m.modelID) {
        throw new Error(`config: provider "${id}" model "${alias}" requires modelID`);
      }
      models[alias] = {
        label: String(m.label ?? alias),
        modelID: resolveEnvVars(String(m.modelID), env),
        contextWindow: Number(m.contextWindow ?? 200000),
        ...(m.thinkingLevel != null ? { thinkingLevel: String(m.thinkingLevel) } : {}),
        ...(m.summarizeThreshold != null ? { summarizeThreshold: Number(m.summarizeThreshold) } : {}),
        ...(m.openRouterRouting != null
          ? { openRouterRouting: parseOpenRouterRouting(id, alias, m.openRouterRouting) }
          : {}),
      };
    }

    const rawAliases = p.aliases as Record<string, string> | undefined;
    const aliases = rawAliases
      ? {
          ...(rawAliases.subagent ? { subagent: String(rawAliases.subagent) } : {}),
          ...(rawAliases.lightweight ? { lightweight: String(rawAliases.lightweight) } : {}),
        }
      : undefined;

    const rawAgents = p.agents as Record<string, unknown> | undefined;
    const agents = rawAgents
      ? Object.fromEntries(Object.entries(rawAgents).map(([name, key]) => [name, String(key)]))
      : undefined;

    providers[id] = {
      ...(p.type ? { type: String(p.type) as ProviderType } : {}),
      ...(p.label ? { label: String(p.label) } : {}),
      ...(p.baseUrl ? { baseUrl: resolveEnvVars(String(p.baseUrl), env) } : {}),
      ...(p.apiKey ? { apiKey: resolveEnvVars(String(p.apiKey), env) } : {}),
      ...(p.authToken ? { authToken: resolveEnvVars(String(p.authToken), env) } : {}),
      ...(p.oauth ? { oauth: String(p.oauth) } : {}),
      ...(p.region ? { region: resolveEnvVars(String(p.region), env) } : {}),
      ...(p.profile ? { profile: resolveEnvVars(String(p.profile), env) } : {}),
      ...(p.headers != null ? { headers: parseHeaders(id, p.headers, env) } : {}),
      models,
      ...(aliases ? { aliases } : {}),
      ...(agents ? { agents } : {}),
    };
  }

  for (const [id, provider] of Object.entries(providers)) {
    const refs = [
      ...Object.entries(provider.aliases ?? {}).map(([tier, ref]) => [`${tier} tier`, ref] as const),
      ...Object.entries(provider.agents ?? {}).map(([agent, ref]) => [`agent "${agent}"`, ref] as const),
    ];
    for (const [slot, ref] of refs) {
      try {
        resolveSubagentTarget(ref, id, providers);
      } catch (err) {
        throw new Error(`config: provider "${id}" ${slot}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const rawListen = (raw.listen ?? {}) as Record<string, unknown>;
  const listen = {
    host: String(rawListen.host ?? '127.0.0.1'),
    port: Number(rawListen.port ?? 7420),
  };

  let memory: MemoryConfig | undefined;
  const rawMemory = raw.memory;
  if (rawMemory && typeof rawMemory === 'object') {
    const m = rawMemory as Record<string, unknown>;
    if (!m.projects || typeof m.projects !== 'object') {
      throw new Error('config: memory requires a projects map');
    }
    const projects: Record<string, MemoryProjectConfig> = {};
    for (const [key, p] of Object.entries(m.projects as Record<string, Record<string, unknown>>)) {
      if (!Array.isArray(p.match) || p.match.length === 0) {
        throw new Error(`config: memory project "${key}" requires match paths`);
      }
      if (!p.apiUrl || !p.apiKey || !p.project) {
        throw new Error(`config: memory project "${key}" requires apiUrl, apiKey, project`);
      }
      projects[key] = {
        match: p.match.map((x) => resolveEnvVars(String(x), env)),
        apiUrl: resolveEnvVars(String(p.apiUrl), env),
        apiKey: resolveEnvVars(String(p.apiKey), env),
        project: resolveEnvVars(String(p.project), env),
      };
    }
    let preferences: MemoryPreferencesConfig | undefined;
    const rawPrefs = m.preferences;
    if (rawPrefs && typeof rawPrefs === 'object') {
      const p = rawPrefs as Record<string, unknown>;
      preferences = {
        ...(p.dir != null ? { dir: String(p.dir) } : {}),
        ...(p.stalenessDays != null ? { stalenessDays: Number(p.stalenessDays) } : {}),
        ...(p.maxTokens != null ? { maxTokens: Number(p.maxTokens) } : {}),
      };
    }
    memory = {
      mode: m.mode === 'write' ? 'write' : 'stage',
      maxTurns: Number(m.maxTurns ?? 30),
      excerptTokens: Number(m.excerptTokens ?? 24000),
      stageDir: String(m.stageDir ?? 'data/memory-staging'),
      settleMs: Number(m.settleMs ?? 600000),
      windowDays: Number(m.windowDays ?? 7),
      ...(m.telegram && typeof m.telegram === 'object'
        ? {
            telegram: {
              botToken: resolveEnvVars(String((m.telegram as Record<string, unknown>).botToken ?? ''), env),
              chatId: resolveEnvVars(String((m.telegram as Record<string, unknown>).chatId ?? ''), env),
            },
          }
        : {}),
      projects,
      ...(preferences ? { preferences } : {}),
    };
  }

  let sleepResolver: SleepResolverConfig | undefined;
  const rawSleep = raw.sleepResolver;
  if (rawSleep && typeof rawSleep === 'object') {
    const s = rawSleep as Record<string, unknown>;
    if (!s.provider || !s.model) {
      throw new Error('config: sleepResolver requires provider and model');
    }
    sleepResolver = {
      provider: String(s.provider),
      model: String(s.model),
    };
  }

  return {
    listen,
    authToken: raw.authToken != null ? resolveEnvVars(String(raw.authToken), env) : '',
    name: raw.name != null ? String(raw.name) : 'local',
    defaultProvider: String(raw.defaultProvider ?? 'anthropic'),
    defaultModel: String(raw.defaultModel ?? 'claude-sonnet-4-6'),
    defaultThinkingLevel: raw.defaultThinkingLevel != null ? String(raw.defaultThinkingLevel) : undefined,
    defaultCwd: raw.defaultCwd != null ? String(raw.defaultCwd) : undefined,
    defaultUser: raw.defaultUser != null ? String(raw.defaultUser) : undefined,
    ringBufferSize: Number(raw.ringBufferSize ?? 5000),
    providers,
    ...(memory ? { memory } : {}),
    ...(sleepResolver ? { sleepResolver } : {}),
    ...(raw.maintainers != null ? { maintainers: Boolean(raw.maintainers) } : {}),
  };
}

/** Resolve config path — `ORC_CONFIG` env wins, otherwise `./config.yaml`. */
export function configPath(): string {
  return process.env.ORC_CONFIG ?? resolve(process.cwd(), 'config.yaml');
}

let cached: OrchestrelConfig | null = null;

export function loadConfig(): OrchestrelConfig {
  if (cached) return cached;
  const path = configPath();
  if (!existsSync(path)) {
    throw new Error(`Config not found at ${path}. Copy config.example.yaml to config.yaml and fill in your providers.`);
  }
  const content = readFileSync(path, 'utf-8');
  cached = parseConfig(content, process.env as Record<string, string | undefined>);
  return cached;
}

/** Test-only: clear cached config. */
export function resetConfigCache(): void {
  cached = null;
}
