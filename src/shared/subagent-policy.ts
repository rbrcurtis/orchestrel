import { existsSync, readFileSync, readdirSync, rmdirSync, rmSync } from 'fs';
import { join } from 'path';
import type { ProviderDef } from './config';

export interface ProviderAliases {
  subagent?: string;
  lightweight?: string;
}

interface AgentPolicy {
  model: string;
  source: string;
}

export interface OrchestrelSubagentPolicy {
  parentProvider: string;
  parentModel: string;
  models: Record<string, Record<string, string>>;
  agents: Record<string, AgentPolicy>;
}

export interface ResolvedSubagentTarget {
  providerId: string;
  modelKey: string;
  modelID: string;
}

const DEFAULT_TIERS = {
  'general-purpose': 'subagent',
  Explore: 'lightweight',
} as const;

function isManagedAgentFile(contents: string): boolean {
  const lines = contents.split(/\r?\n/);
  if (lines[0] !== '---') return false;

  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') return false;
    if (/^managed_by:\s*orchestrel\s*$/.test(lines[i])) return true;
  }

  return false;
}

export function resolveSubagentTarget(
  ref: string,
  defaultProviderId: string,
  providers: Record<string, Pick<ProviderDef, 'models'>>,
): ResolvedSubagentTarget {
  const slash = ref.indexOf('/');
  const providerId = slash > 0 ? ref.slice(0, slash) : defaultProviderId;
  const modelKey = slash > 0 ? ref.slice(slash + 1) : ref;
  const provider = providers[providerId];
  if (!provider) throw new Error(`unknown provider "${providerId}" in subagent model "${ref}"`);
  const model = provider.models[modelKey];
  if (!model) throw new Error(`unknown model key "${modelKey}" for provider "${providerId}" in subagent model "${ref}"`);
  return { providerId, modelKey, modelID: model.modelID };
}

export function buildSubagentPolicy(
  providerId: string,
  parentModelId: string,
  providers: Record<string, Pick<ProviderDef, 'models' | 'aliases' | 'agents'>>,
): OrchestrelSubagentPolicy {
  const provider = providers[providerId];
  if (!provider) throw new Error(`unknown provider "${providerId}"`);

  const models: Record<string, Record<string, string>> = {};
  const allow = (target: ResolvedSubagentTarget) => {
    const map = (models[target.providerId] ??= {});
    map[target.modelKey] = target.modelID;
    map[target.modelID] = target.modelID;
  };

  for (const [key, model] of Object.entries(provider.models)) {
    allow({ providerId, modelKey: key, modelID: model.modelID });
  }

  const agents: Record<string, AgentPolicy> = {};

  for (const [name, tier] of Object.entries(DEFAULT_TIERS)) {
    const keys = Object.keys(provider.models);
    const firstKey = keys[0];
    if (!firstKey) continue;
    const alias = provider.aliases?.[tier];
    const key = alias ? alias : tier === 'subagent' ? (keys[1] ?? firstKey) : (keys[2] ?? keys[1] ?? firstKey);
    const target = resolveSubagentTarget(key, providerId, providers);
    allow(target);
    agents[name] = { model: `${target.providerId}/${target.modelID}`, source: `${tier} tier` };
  }
  agents.Plan = { model: `${providerId}/${parentModelId}`, source: 'parent model' };

  for (const [name, ref] of Object.entries(provider.agents ?? {})) {
    const target = resolveSubagentTarget(ref, providerId, providers);
    allow(target);
    agents[name] = { model: `${target.providerId}/${target.modelID}`, source: 'agent override' };
  }

  return {
    parentProvider: providerId,
    parentModel: `${providerId}/${parentModelId}`,
    models,
    agents,
  };
}

export function serializeSubagentPolicy(policy: OrchestrelSubagentPolicy): string {
  return JSON.stringify(parseSubagentPolicy(JSON.stringify(policy)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateQualifiedModel(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[^/\s]+\/\S+$/.test(value)) {
    throw new Error(`${field} must be a fully qualified provider/modelID`);
  }
  return value;
}

export function parseSubagentPolicy(value: string): OrchestrelSubagentPolicy {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('invalid Orchestrel subagent policy JSON');
  }
  if (!isRecord(parsed)) throw new Error('invalid Orchestrel subagent policy');
  if (typeof parsed.parentProvider !== 'string' || !parsed.parentProvider) {
    throw new Error('subagent policy parentProvider must be a non-empty string');
  }
  const parentModel = validateQualifiedModel(parsed.parentModel, 'subagent policy parentModel');
  if (parentModel.slice(0, parentModel.indexOf('/')) !== parsed.parentProvider) {
    throw new Error(`subagent policy parentModel provider must equal parentProvider "${parsed.parentProvider}"`);
  }
  if (!isRecord(parsed.models)) throw new Error('subagent policy models must be an object');

  const models: Record<string, Record<string, string>> = {};
  for (const [providerId, entries] of Object.entries(parsed.models)) {
    if (!providerId) throw new Error('subagent policy models provider ids must be non-empty');
    if (!isRecord(entries)) throw new Error(`subagent policy models for provider "${providerId}" must be an object`);
    const map: Record<string, string> = {};
    for (const [name, modelId] of Object.entries(entries)) {
      if (!name || typeof modelId !== 'string' || !modelId) {
        throw new Error(`subagent policy model "${name}" for provider "${providerId}" must be a non-empty string`);
      }
      map[name] = modelId;
    }
    models[providerId] = map;
  }
  if (!models[parsed.parentProvider]) {
    throw new Error(`subagent policy models must include parentProvider "${parsed.parentProvider}"`);
  }
  if (!isRecord(parsed.agents)) throw new Error('subagent policy agents must be an object');

  const agents: Record<string, AgentPolicy> = {};
  for (const [name, agent] of Object.entries(parsed.agents)) {
    if (!isRecord(agent) || typeof agent.source !== 'string' || !agent.source) {
      throw new Error(`subagent policy agent "${name}" must have non-empty model and source strings`);
    }
    const model = validateQualifiedModel(agent.model, `subagent policy agent "${name}" model`);
    const provider = model.slice(0, model.indexOf('/'));
    if (!models[provider]) {
      throw new Error(`subagent policy agent "${name}" provider "${provider}" is not in models`);
    }
    agents[name] = { model, source: agent.source };
  }

  return {
    parentProvider: parsed.parentProvider,
    parentModel,
    models,
    agents,
  };
}

/** Remove only marker-tagged legacy `.pi/agents` overrides, never user Pi files. */
export function cleanupManagedSubagentFiles(cwd: string): void {
  try {
    const piDir = join(cwd, '.pi');
    const agentsDir = join(piDir, 'agents');
    if (!existsSync(agentsDir)) return;

    for (const file of readdirSync(agentsDir)) {
      if (!file.endsWith('.md')) continue;
      const path = join(agentsDir, file);
      if (isManagedAgentFile(readFileSync(path, 'utf-8'))) rmSync(path);
    }

    if (readdirSync(agentsDir).length !== 0) return;
    rmdirSync(agentsDir);
    if (existsSync(piDir) && readdirSync(piDir).length === 0) rmdirSync(piDir);
  } catch (err) {
    console.warn(`[orcd] failed to clean legacy managed subagent files in ${cwd}:`, err);
  }
}
