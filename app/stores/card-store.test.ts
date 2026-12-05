import { describe, expect, it, vi } from 'vitest';
import { CardStore } from './card-store';
import type { Card } from '../../src/shared/ws-protocol';
import type { WsClient } from '../lib/ws-client';

const wsClient = vi.hoisted(() => ({ current: {} as WsClient }));
vi.mock('../lib/ws-client', () => ({ getWsClient: () => wsClient.current }));

function useWs(client: Record<string, unknown>) {
  wsClient.current = client as unknown as WsClient;
}

type CreatePayload = {
  description: string;
  title: string;
  column: string;
  projectId: number;
  model: string | undefined;
  thinkingLevel: 'off' | 'low' | 'medium' | 'high' | undefined;
  summarizeThreshold?: number;
  archiveOthers: boolean;
};

type SuggestPayload = { description: string };

type MockEmit = ReturnType<typeof vi.fn> &
  ((event: 'card:suggestTitle' | 'card:create', data: SuggestPayload | CreatePayload) => Promise<unknown>);

function makeCard(overrides?: Partial<Card>): Card {
  return {
    id: 501,
    title: 'New chat',
    description: 'Initial prompt text',
    column: 'running',
    position: 0,
    projectId: 12,
    prUrl: null,
    sessionId: null,
    worktreeBranch: null,
    sandbox: false,
    priority: false,
    sourceBranch: null,
    model: 'sonnet',
    provider: 'anthropic',
    nodeName: 'local',
    thinkingLevel: 'high',
    summarizeThreshold: 0.6,
    promptsSent: 0,
    turnsCompleted: 0,
    contextTokens: 0,
    contextWindow: 200000,
    createdAt: '2026-05-07T00:00:00.000Z',
    updatedAt: '2026-05-07T00:00:00.000Z',
    ...overrides,
  };
}

describe('CardStore.createChatCard', () => {
  it('uses suggested title for initial chat card creation', async () => {
    const emit: MockEmit = vi
      .fn()
      .mockResolvedValueOnce('Quick fix flaky test')
      .mockResolvedValueOnce(makeCard({ title: 'Quick fix flaky test', description: 'Build a new component' }));

    const store = new CardStore();
    useWs({ emit });

    const card = await store.createChatCard({
      description: 'Build a new component',
      projectId: 12,
      summarizeThreshold: 0.6,
    });

    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenNthCalledWith(1, 'card:suggestTitle', { description: 'Build a new component' });
    expect(emit).toHaveBeenNthCalledWith(2, 'card:create', {
      title: 'Quick fix flaky test',
      description: 'Build a new component',
      column: 'running',
      projectId: 12,
      summarizeThreshold: 0.6,
      archiveOthers: true,
      model: undefined,
      thinkingLevel: undefined,
    });
    expect(card.title).toBe('Quick fix flaky test');
  });

  it('falls back to New Card when suggested title is empty', async () => {
    const emit: MockEmit = vi
      .fn()
      .mockResolvedValueOnce('   ')
      .mockResolvedValueOnce(makeCard({ title: 'New Card' }));

    const store = new CardStore();
    useWs({ emit });

    await store.createChatCard({
      description: 'What is this issue?',
      projectId: 12,
      model: 'sonnet',
      thinkingLevel: 'high',
    });

    expect(emit).toHaveBeenCalledWith('card:create', expect.objectContaining({ title: 'New Card', projectId: 12 }));
    expect(emit.mock.calls[1]).toEqual([
      'card:create',
      expect.objectContaining({ description: 'What is this issue?' }),
    ]);
  });

  it('falls back to New Card when suggestTitle fails', async () => {
    const emit: MockEmit = vi
      .fn()
      .mockRejectedValueOnce(new Error('suggestion failed'))
      .mockResolvedValueOnce(makeCard({ title: 'New Card' }));

    const store = new CardStore();
    useWs({ emit });

    await store.createChatCard({ description: 'Need idea', projectId: 12, summarizeThreshold: 0.8 });

    expect(emit).toHaveBeenCalledWith(
      'card:create',
      expect.objectContaining({
        title: 'New Card',
        description: 'Need idea',
        projectId: 12,
        summarizeThreshold: 0.8,
        archiveOthers: true,
        model: undefined,
        thinkingLevel: undefined,
      }),
    );
    expect(store.cards.get(501)?.title).toBe('New Card');
  });
});

describe('CardStore.cardsByColumn', () => {
  function seededRunning(): CardStore {
    const store = new CardStore();
    store.cards.set(1, makeCard({ id: 1, column: 'running', position: 0 }));
    store.cards.set(2, makeCard({ id: 2, column: 'running', position: 1, priority: true }));
    return store;
  }

  it('orders running by position ASC with starred cards pinned to the front', () => {
    const store = seededRunning();
    store.cards.set(3, makeCard({ id: 3, column: 'running', position: 2 }));
    store.cards.set(4, makeCard({ id: 4, column: 'running', position: 3, priority: true }));
    expect(store.cardsByColumn('running').map((c) => c.id)).toEqual([2, 4, 1, 3]);
  });

  it('orders other sections by updatedAt ASC with starred cards pinned to the front', () => {
    const store = new CardStore();
    store.cards.set(1, makeCard({ id: 1, column: 'review', updatedAt: '2026-05-07T01:00:00Z' }));
    store.cards.set(2, makeCard({ id: 2, column: 'review', priority: true, updatedAt: '2026-05-07T03:00:00Z' }));
    store.cards.set(3, makeCard({ id: 3, column: 'review', updatedAt: '2026-05-07T02:00:00Z' }));
    store.cards.set(4, makeCard({ id: 4, column: 'review', priority: true, updatedAt: '2026-05-07T00:00:00Z' }));
    expect(store.cardsByColumn('review').map((c) => c.id)).toEqual([4, 2, 1, 3]);
  });

  it('orders archive by updatedAt DESC, ignoring stars', () => {
    const store = new CardStore();
    store.cards.set(1, makeCard({ id: 1, column: 'archive', updatedAt: '2026-05-07T02:00:00Z' }));
    store.cards.set(2, makeCard({ id: 2, column: 'archive', priority: true, updatedAt: '2026-05-07T01:00:00Z' }));
    store.cards.set(3, makeCard({ id: 3, column: 'archive', updatedAt: '2026-05-07T03:00:00Z' }));
    expect(store.cardsByColumn('archive').map((c) => c.id)).toEqual([3, 1, 2]);
  });
});

describe('CardStore payload freshness', () => {
  const newer = makeCard({ id: 9, title: 'Newer title', column: 'review', updatedAt: '2026-05-07T05:00:00.000Z' });
  const older = makeCard({ id: 9, title: 'Older title', column: 'backlog', updatedAt: '2026-05-07T01:00:00.000Z' });

  function seeded(): { store: CardStore; changes: Array<{ column: string; previous: string | undefined }> } {
    const changes: Array<{ column: string; previous: string | undefined }> = [];
    const store = new CardStore();
    useWs({
      emit: vi.fn(async () => ({ cards: [older], nextCursor: undefined, total: 1 })),
    });
    store.setOnCardChange((card, previous) => changes.push({ column: card.column, previous }));
    store.mergeCard(newer);
    changes.length = 0;
    return { store, changes };
  }

  it('does not revert a card from an older page payload', async () => {
    const { store } = seeded();

    await store.loadPage('backlog');

    expect(store.getCard(9)).toMatchObject({
      title: 'Newer title',
      column: 'review',
      updatedAt: '2026-05-07T05:00:00.000Z',
    });
  });

  it('does not fire the card-change hook for an older page payload', async () => {
    const { store, changes } = seeded();

    await store.loadPage('backlog');

    expect(changes).toEqual([]);
  });

  it('applies a newer payload and reports the column change', () => {
    const { store, changes } = seeded();
    const update = makeCard({ id: 9, column: 'done', updatedAt: '2026-05-07T06:00:00.000Z' });

    store.mergeCard(update);

    expect(store.getCard(9)?.column).toBe('done');
    expect(changes).toEqual([{ column: 'done', previous: 'review' }]);
  });

  it('applies an equal updatedAt payload', () => {
    const { store } = seeded();
    const sameStamp = makeCard({ id: 9, title: 'Same stamp', updatedAt: '2026-05-07T05:00:00.000Z' });

    store.mergeCard(sameStamp);

    expect(store.getCard(9)?.title).toBe('Same stamp');
  });
});
