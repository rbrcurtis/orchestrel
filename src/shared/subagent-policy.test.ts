import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildSubagentPolicy,
  cleanupManagedSubagentFiles,
  parseSubagentPolicy,
  serializeSubagentPolicy,
} from './subagent-policy';

const model = (modelID: string) => ({ label: modelID, modelID, contextWindow: 200000 });

describe('buildSubagentPolicy', () => {
  it('maps aliases and granular overrides to fully qualified models', () => {
    expect(
      buildSubagentPolicy('chatgpt', 'gpt-5.5', {
        chatgpt: {
          models: {
            main: model('gpt-5.5'),
            mini: model('gpt-5.4-mini'),
            nano: model('gpt-5.4-nano'),
          },
          aliases: { subagent: 'mini', lightweight: 'nano' },
          agents: { Plan: 'main' },
        },
      }),
    ).toMatchObject({
      parentProvider: 'chatgpt',
      parentModel: 'chatgpt/gpt-5.5',
      models: {
        chatgpt: {
          main: 'gpt-5.5',
          'gpt-5.5': 'gpt-5.5',
          mini: 'gpt-5.4-mini',
          nano: 'gpt-5.4-nano',
        },
      },
      agents: {
        'general-purpose': { model: 'chatgpt/gpt-5.4-mini', source: 'subagent tier' },
        Explore: { model: 'chatgpt/gpt-5.4-nano', source: 'lightweight tier' },
        Plan: { model: 'chatgpt/gpt-5.5', source: 'agent override' },
      },
    });
  });

  it('uses positional fallback and parent model for Plan', () => {
    expect(
      buildSubagentPolicy('kimi', 'main-id', {
        kimi: {
          models: {
            main: model('main-id'),
            worker: model('worker-id'),
            small: model('small-id'),
          },
        },
      }).agents,
    ).toEqual({
      'general-purpose': { model: 'kimi/worker-id', source: 'subagent tier' },
      Explore: { model: 'kimi/small-id', source: 'lightweight tier' },
      Plan: { model: 'kimi/main-id', source: 'parent model' },
    });
  });

  it('uses positional fallback for a tier with no configured alias', () => {
    expect(
      buildSubagentPolicy('kimi', 'main-id', {
        kimi: {
          models: {
            main: model('main-id'),
            worker: model('worker-id'),
            small: model('small-id'),
          },
          aliases: { subagent: 'main' },
        },
      }).agents,
    ).toMatchObject({
      'general-purpose': { model: 'kimi/main-id', source: 'subagent tier' },
      Explore: { model: 'kimi/small-id', source: 'lightweight tier' },
    });
  });

  it('resolves cross-provider provider/model references in aliases and agent overrides', () => {
    const policy = buildSubagentPolicy('go', 'deepseek-v4.1-flash', {
      go: {
        models: { 'deepseek-v4.1-flash': model('deepseek-v4.1-flash') },
        aliases: { subagent: 'ray/coder', lightweight: 'ray/coder' },
      },
      ray: {
        models: { coder: model('coder'), spark: model('spark') },
      },
    });

    expect(policy.agents).toEqual({
      'general-purpose': { model: 'ray/coder', source: 'subagent tier' },
      Explore: { model: 'ray/coder', source: 'lightweight tier' },
      Plan: { model: 'go/deepseek-v4.1-flash', source: 'parent model' },
    });
    expect(policy.models.ray).toEqual({ coder: 'coder' });
  });

  it('resolves a cross-provider agent override to the target modelID', () => {
    const policy = buildSubagentPolicy('trackable', 'auto', {
      trackable: {
        models: { auto: model('auto') },
        agents: { Explore: 'ray/coder' },
      },
      ray: {
        models: { coder: model('qwen3.8-27b') },
      },
    });

    expect(policy.agents.Explore).toEqual({ model: 'ray/qwen3.8-27b', source: 'agent override' });
    expect(policy.models.ray).toEqual({ coder: 'qwen3.8-27b', 'qwen3.8-27b': 'qwen3.8-27b' });
  });

  it('throws for configured unknown local and cross-provider model refs', () => {
    expect(() =>
      buildSubagentPolicy('trackable', 'auto', {
        trackable: {
          models: { main: model('auto') },
          agents: { Explore: 'missing' },
        },
      }),
    ).toThrow('unknown model key "missing" for provider "trackable"');
    expect(() =>
      buildSubagentPolicy('trackable', 'auto', {
        trackable: {
          models: { main: model('auto') },
          agents: { Explore: 'ghost/coder' },
        },
      }),
    ).toThrow('unknown provider "ghost"');
  });
});

describe('subagent policy serialization', () => {
  it('round-trips a valid policy', () => {
    const policy = buildSubagentPolicy('kimi', 'main-id', { kimi: { models: { main: model('main-id') } } });
    expect(parseSubagentPolicy(serializeSubagentPolicy(policy))).toEqual(policy);
  });

  it('accepts a cross-provider agent model and rejects malformed models', () => {
    const policy = buildSubagentPolicy('go', 'flash', {
      go: {
        models: { flash: model('flash') },
        aliases: { subagent: 'ray/coder' },
      },
      ray: { models: { coder: model('coder') } },
    });
    expect(parseSubagentPolicy(serializeSubagentPolicy(policy)).agents['general-purpose']?.model).toBe('ray/coder');
    expect(() => parseSubagentPolicy(JSON.stringify({ ...policy, models: undefined }))).toThrow(
      'subagent policy models must be an object',
    );
    expect(() => parseSubagentPolicy(JSON.stringify({ ...policy, models: {} }))).toThrow(
      'subagent policy models must include parentProvider "go"',
    );
    expect(() =>
      parseSubagentPolicy(JSON.stringify({ ...policy, models: { go: { flash: 42 } } })),
    ).toThrow('subagent policy model "flash" for provider "go" must be a non-empty string');
  });

  it('rejects bare and mismatched parent models and bare agent models', () => {
    const policy = buildSubagentPolicy('kimi', 'main-id', { kimi: { models: { main: model('main-id') } } });

    expect(() => parseSubagentPolicy(JSON.stringify({ ...policy, parentModel: 'main-id' }))).toThrow(
      'subagent policy parentModel must be a fully qualified provider/modelID',
    );
    expect(() => parseSubagentPolicy(JSON.stringify({ ...policy, parentModel: 'other/main-id' }))).toThrow(
      'subagent policy parentModel provider must equal parentProvider "kimi"',
    );
    expect(() =>
      parseSubagentPolicy(
        JSON.stringify({
          ...policy,
          agents: { Explore: { model: 'small-id', source: 'test' } },
        }),
      ),
    ).toThrow('subagent policy agent "Explore" model must be a fully qualified provider/modelID');
    expect(() =>
      parseSubagentPolicy(
        JSON.stringify({
          ...policy,
          agents: { Explore: { model: 'other/small-id', source: 'test' } },
        }),
      ),
    ).toThrow('subagent policy agent "Explore" provider "other" is not in models');
  });
});

describe('cleanupManagedSubagentFiles', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orchestrel-policy-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('deletes only Orchestrel-managed agent files and prunes empty directories', () => {
    const agents = join(dir, '.pi', 'agents');
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, 'Explore.md'), '---\nmanaged_by: orchestrel\n---\n');
    writeFileSync(join(agents, 'Custom.md'), '---\ndescription: custom\n---\n');
    writeFileSync(join(dir, '.pi', 'settings.json'), '{}');

    cleanupManagedSubagentFiles(dir);

    expect(existsSync(join(agents, 'Explore.md'))).toBe(false);
    expect(readFileSync(join(agents, 'Custom.md'), 'utf-8')).toContain('custom');
    expect(readFileSync(join(dir, '.pi', 'settings.json'), 'utf-8')).toBe('{}');
    expect(existsSync(agents)).toBe(true);

    rmSync(join(agents, 'Custom.md'));
    cleanupManagedSubagentFiles(dir);
    expect(existsSync(agents)).toBe(false);
    expect(existsSync(join(dir, '.pi'))).toBe(true);
  });

  it('keeps an unmarked file whose body mentions the managed marker', () => {
    const agents = join(dir, '.pi', 'agents');
    mkdirSync(agents, { recursive: true });
    const custom = join(agents, 'Custom.md');
    writeFileSync(custom, '---\ndescription: custom\n---\nThe body mentions managed_by: orchestrel.');

    cleanupManagedSubagentFiles(dir);

    expect(readFileSync(custom, 'utf-8')).toContain('managed_by: orchestrel');
  });

  it('does not create .pi in a clean project', () => {
    cleanupManagedSubagentFiles(dir);
    expect(existsSync(join(dir, '.pi'))).toBe(false);
  });
});
