import {
  createEventBus,
  DefaultResourceLoader,
  type EventBus,
  type ExtensionAPI,
} from '@earendil-works/pi-coding-agent';
import { describe, expect, it, vi } from 'vitest';
import type { OrchestrelSubagentPolicy } from '../shared/subagent-policy';
import { createOrchestrelSubagentPolicyExtension, ORCHESTREL_SUBAGENT_POLICY_ENV } from './orchestrel-subagent-policy';

type Request = {
  agentType: string;
  requestedModel?: string;
  parentProvider: string;
  parentModel: string;
  decision?: { model: string; source: string } | { error: string };
};

const trackablePolicy: OrchestrelSubagentPolicy = {
  parentProvider: 'trackable',
  parentModel: 'trackable/auto',
  models: {
    trackable: {
      auto: 'auto',
      'claude-sonnet-4-6': 'claude-sonnet-4-6',
      'claude-opus-4-6': 'claude-opus-4-6',
      'gpt-5.6-sol': 'gpt-5.6-sol',
    },
  },
  agents: {
    Explore: { model: 'trackable/claude-opus-4-6', source: 'lightweight tier' },
  },
};

function loadPolicyFactory(
  bus: EventBus,
  policy: OrchestrelSubagentPolicy,
  onDecision?: (input: { agentType: string; decision: { model: string; source: string } | { error: string } }) => void,
) {
  const shutdown = vi.fn();
  const pi = {
    events: bus,
    on: (event: string, handler: () => void) => {
      if (event === 'session_shutdown') shutdown.mockImplementation(handler);
    },
  } as unknown as ExtensionAPI;
  createOrchestrelSubagentPolicyExtension(policy, { onDecision })(pi);
  return shutdown;
}

function request(bus: EventBus, value: Omit<Request, 'decision'>): Request {
  const req: Request = { ...value };
  bus.emit('subagents:model-policy', req);
  return req;
}

function validateRequest(value: Omit<Request, 'decision'>): void {
  let handler: ((raw: unknown) => void) | undefined;
  const pi = {
    events: {
      on: (_channel: string, listener: (raw: unknown) => void) => {
        handler = listener;
        return () => {};
      },
    },
    on: () => {},
  } as unknown as ExtensionAPI;
  createOrchestrelSubagentPolicyExtension(trackablePolicy)(pi);
  handler!(value);
}

describe('Orchestrel subagent policy extension', () => {
  it('returns mapped models and lets explicit same-provider models win', () => {
    const bus = createEventBus();
    loadPolicyFactory(bus, trackablePolicy);

    const mapped = request(bus, {
      agentType: 'Explore',
      parentProvider: 'trackable',
      parentModel: 'trackable/auto',
    });
    expect(mapped.decision).toEqual({ model: 'trackable/claude-opus-4-6', source: 'lightweight tier' });

    const explicit = request(bus, {
      agentType: 'Explore',
      requestedModel: 'trackable/auto',
      parentProvider: 'trackable',
      parentModel: 'trackable/auto',
    });
    expect(explicit.decision).toEqual({ model: 'trackable/auto', source: 'explicit' });
  });

  it('accepts explicit cross-provider models configured as subagent targets', () => {
    const bus = createEventBus();
    const policy: OrchestrelSubagentPolicy = {
      parentProvider: 'go',
      parentModel: 'go/flash',
      models: {
        go: { flash: 'flash' },
        ray: { coder: 'qwen3.8-27b', 'qwen3.8-27b': 'qwen3.8-27b' },
      },
      agents: { Explore: { model: 'ray/qwen3.8-27b', source: 'lightweight tier' } },
    };
    loadPolicyFactory(bus, policy);

    expect(
      request(bus, {
        agentType: 'Explore',
        requestedModel: 'ray/coder',
        parentProvider: 'go',
        parentModel: 'go/flash',
      }).decision,
    ).toEqual({ model: 'ray/qwen3.8-27b', source: 'explicit' });

    expect(
      request(bus, {
        agentType: 'Explore',
        requestedModel: 'ray/spark',
        parentProvider: 'go',
        parentModel: 'go/flash',
      }).decision,
    ).toEqual({
      error: 'Subagent model "ray/spark" is not allowed. This session uses provider "go".',
    });
  });

  it('accepts a dynamically changed parent model on the policy provider', () => {
    const bus = createEventBus();
    loadPolicyFactory(bus, trackablePolicy);

    expect(
      request(bus, {
        agentType: 'Explore',
        parentProvider: 'trackable',
        parentModel: 'trackable/claude-sonnet-4-6',
      }).decision,
    ).toEqual({ model: 'trackable/claude-opus-4-6', source: 'lightweight tier' });
  });

  it('rejects malformed and cross-provider parent model identities', () => {
    for (const parentModel of ['auto', 'trackable/', 'trackable/claude/sonnet', 'trackable/claude sonnet']) {
      expect(() =>
        validateRequest({
          agentType: 'Explore',
          parentProvider: 'trackable',
          parentModel,
        }),
      ).toThrow('subagent model policy request parentModel must be a fully qualified provider/modelID');
    }
    expect(() =>
      validateRequest({
        agentType: 'Explore',
        parentProvider: 'trackable',
        parentModel: 'anthropic/claude-sonnet-4-6',
      }),
    ).toThrow('subagent model policy request parentModel provider must equal parentProvider "trackable"');
  });

  it('reports the selected model to an optional decision callback', () => {
    const bus = createEventBus();
    const onDecision = vi.fn();
    loadPolicyFactory(bus, trackablePolicy, onDecision);

    request(bus, {
      agentType: 'Explore',
      parentProvider: 'trackable',
      parentModel: 'trackable/auto',
    });

    expect(onDecision).toHaveBeenCalledWith({
      agentType: 'Explore',
      decision: { model: 'trackable/claude-opus-4-6', source: 'lightweight tier' },
    });
  });

  it('rejects explicit and parent providers that do not match policy', () => {
    const bus = createEventBus();
    loadPolicyFactory(bus, trackablePolicy);

    expect(
      request(bus, {
        agentType: 'Explore',
        requestedModel: 'anthropic/claude-opus-4-6',
        parentProvider: 'trackable',
        parentModel: 'trackable/auto',
      }).decision,
    ).toEqual({
      error: 'Subagent model "anthropic/claude-opus-4-6" is not allowed. This session uses provider "trackable".',
    });
    expect(
      request(bus, {
        agentType: 'Explore',
        parentProvider: 'anthropic',
        parentModel: 'anthropic/claude-opus-4-6',
      }).decision,
    ).toEqual({
      error: 'Subagent policy provider "trackable" does not match parent provider "anthropic".',
    });
  });

  it('accepts bare same-provider model names and rejects unknown ones', () => {
    const bus = createEventBus();
    loadPolicyFactory(bus, trackablePolicy);

    expect(
      request(bus, {
        agentType: 'Explore',
        requestedModel: 'auto',
        parentProvider: 'trackable',
        parentModel: 'trackable/auto',
      }).decision,
    ).toEqual({ model: 'trackable/auto', source: 'explicit' });

    expect(
      request(bus, {
        agentType: 'Explore',
        requestedModel: 'claude-opus-4-6',
        parentProvider: 'trackable',
        parentModel: 'trackable/auto',
      }).decision,
    ).toEqual({ model: 'trackable/claude-opus-4-6', source: 'explicit' });

    expect(
      request(bus, {
        agentType: 'Explore',
        requestedModel: 'gpt-5.4',
        parentProvider: 'trackable',
        parentModel: 'trackable/auto',
      }).decision,
    ).toEqual({
      error: 'Subagent model "gpt-5.4" is not allowed. This session uses provider "trackable".',
    });

    expect(
      request(bus, {
        agentType: 'Explore',
        requestedModel: 'trackable/gpt-5.4',
        parentProvider: 'trackable',
        parentModel: 'trackable/auto',
      }).decision,
    ).toEqual({
      error: 'Subagent model "trackable/gpt-5.4" is not allowed. This session uses provider "trackable".',
    });
  });

  it('keeps concurrent policies isolated across resource loaders and event buses', async () => {
    const trackable = createEventBus();
    const chatgpt = createEventBus();
    const loaderOptions = {
      cwd: process.cwd(),
      agentDir: process.cwd(),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    };
    const trackableLoader = new DefaultResourceLoader({
      ...loaderOptions,
      eventBus: trackable,
      extensionFactories: [createOrchestrelSubagentPolicyExtension(trackablePolicy)],
    });
    const chatgptLoader = new DefaultResourceLoader({
      ...loaderOptions,
      eventBus: chatgpt,
      extensionFactories: [
        createOrchestrelSubagentPolicyExtension({
          parentProvider: 'chatgpt',
          parentModel: 'chatgpt/gpt-5.5',
          models: { chatgpt: { 'gpt-5.5': 'gpt-5.5', 'gpt-5.4-nano': 'gpt-5.4-nano' } },
          agents: { Explore: { model: 'chatgpt/gpt-5.4-nano', source: 'lightweight tier' } },
        }),
      ],
    });
    await Promise.all([trackableLoader.reload(), chatgptLoader.reload()]);

    const [trackableResult, chatgptResult] = await Promise.all([
      Promise.resolve().then(() =>
        request(trackable, {
          agentType: 'Explore',
          parentProvider: 'trackable',
          parentModel: 'trackable/auto',
        }),
      ),
      Promise.resolve().then(() =>
        request(chatgpt, {
          agentType: 'Explore',
          parentProvider: 'chatgpt',
          parentModel: 'chatgpt/gpt-5.5',
        }),
      ),
    ]);

    expect(trackableResult.decision).toEqual({ model: 'trackable/claude-opus-4-6', source: 'lightweight tier' });
    expect(chatgptResult.decision).toEqual({ model: 'chatgpt/gpt-5.4-nano', source: 'lightweight tier' });
  });

  it('leaves a previous policy decision alone and unsubscribes at session shutdown', () => {
    const bus = createEventBus();
    const shutdown = loadPolicyFactory(bus, trackablePolicy);
    const decided = request(bus, {
      agentType: 'Explore',
      parentProvider: 'trackable',
      parentModel: 'trackable/auto',
    });
    decided.decision = { model: 'trackable/preselected', source: 'another policy' };
    bus.emit('subagents:model-policy', decided);
    expect(decided.decision).toEqual({ model: 'trackable/preselected', source: 'another policy' });

    shutdown();
    expect(
      request(bus, {
        agentType: 'Explore',
        parentProvider: 'trackable',
        parentModel: 'trackable/auto',
      }).decision,
    ).toBeUndefined();
  });

  it('fails closed when the default entrypoint policy is absent', async () => {
    const env = process.env[ORCHESTREL_SUBAGENT_POLICY_ENV];
    delete process.env[ORCHESTREL_SUBAGENT_POLICY_ENV];
    const { default: fromEnv } = await import('./orchestrel-subagent-policy');
    const bus = createEventBus();
    const pi = { events: bus, on: vi.fn() } as unknown as ExtensionAPI;

    expect(() => fromEnv(pi)).toThrow(`Missing ${ORCHESTREL_SUBAGENT_POLICY_ENV}`);
    if (env === undefined) delete process.env[ORCHESTREL_SUBAGENT_POLICY_ENV];
    else process.env[ORCHESTREL_SUBAGENT_POLICY_ENV] = env;
  });
});
