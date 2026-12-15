// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Card } from '../../src/shared/ws-protocol';
import type { SlotState } from '../lib/resolve-pin';
import { RootStore } from './root-store';

function makeCard(overrides: Partial<Card> & { id: number }): Card {
  return {
    title: `Card ${overrides.id}`,
    description: '',
    column: 'backlog',
    position: 0,
    projectId: null,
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
    createdAt: '2026-03-20T00:00:00.000Z',
    updatedAt: '2026-03-20T00:00:00.000Z',
    ...overrides,
  };
}

const stores: RootStore[] = [];

function makeStore(cards: Card[] = [], columnCount = 1): RootStore {
  localStorage.setItem('dispatcher-column-count', JSON.stringify(columnCount));
  const store = new RootStore();
  stores.push(store);
  if (cards.length > 0) store.cards.hydrate(cards, true);
  store.board.sync();
  return store;
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  for (const store of stores) store.dispose();
  stores.length = 0;
});

describe('board store persistence and migration', () => {
  it('reads initial slots and column count from localStorage', () => {
    const stored: SlotState[] = [{ type: 'empty' }, { type: 'pinned', projectId: 10 }];
    localStorage.setItem('dispatcher-slots', JSON.stringify(stored));
    const store = makeStore([], 2);
    expect(store.board.slots).toEqual(stored);
    expect(store.board.columnCount).toBe(2);
  });

  it('migrates old slot and pin keys into SlotState[]', () => {
    localStorage.setItem('dispatcher-column-slots', JSON.stringify([null, 5, null]));
    localStorage.setItem('dispatcher-column-pins', JSON.stringify([null, null, 10]));
    const store = makeStore([], 3);
    expect(store.board.slots[0]).toEqual({ type: 'empty' });
    expect(store.board.slots[1]).toEqual({ type: 'manual', cardId: 5 });
    expect(store.board.slots[2]).toEqual({ type: 'pinned', projectId: 10 });
    expect(localStorage.getItem('dispatcher-column-slots')).toBeNull();
    expect(localStorage.getItem('dispatcher-column-pins')).toBeNull();
    expect(JSON.parse(localStorage.getItem('dispatcher-slots')!)[1]).toEqual({ type: 'manual', cardId: 5 });
  });

  it('persists slot changes and column count changes', () => {
    const store = makeStore([], 2);
    store.board.pinSlot(1, 10);
    store.board.setColumnCount(3);
    expect(store.board.slots).toHaveLength(3);
    expect(JSON.parse(localStorage.getItem('dispatcher-slots')!)[1]).toEqual({ type: 'pinned', projectId: 10 });
    expect(JSON.parse(localStorage.getItem('dispatcher-column-count')!)).toBe(3);
  });

  it('evicts missing manual cards and pins overrides while preserving pins', () => {
    localStorage.setItem(
      'dispatcher-slots',
      JSON.stringify([
        { type: 'manual', cardId: 1 },
        { type: 'pinned', projectId: 10, cardId: 2 },
      ] satisfies SlotState[]),
    );
    const store = makeStore([makeCard({ id: 1 }), makeCard({ id: 2 })], 2);
    store.cards.hydrate([], true);
    store.board.sync();
    expect(store.board.slots[0]).toEqual({ type: 'empty' });
    expect(store.board.slots[1]).toEqual({ type: 'pinned', projectId: 10 });
  });
});

describe('board store resolver', () => {
  it('resolves review cards into pinned slots and flashes new arrivals', () => {
    const store = makeStore([], 2);
    store.board.pinSlot(1, 10);
    expect(store.board.flashSlot).toBeNull();
    store.cards.hydrate([makeCard({ id: 1, projectId: 10, column: 'review' })], true);
    store.board.sync();
    expect(store.board.resolvedCards.get(1)).toBe(1);
    expect(store.board.flashSlot).toBe(1);
    store.board.clearFlash();
    expect(store.board.flashSlot).toBeNull();
  });

  it('clears sticky running state when a review card becomes available', () => {
    localStorage.setItem('dispatcher-slots', JSON.stringify([{ type: 'pinned', projectId: 10 }] satisfies SlotState[]));
    const staysRunning = makeCard({ id: 2, projectId: 10, column: 'running', updatedAt: '2026-03-20T02:00:00Z' });
    const becomesReview = makeCard({ id: 1, projectId: 10, column: 'running', updatedAt: '2026-03-20T01:00:00Z' });
    const store = makeStore([staysRunning, becomesReview], 1);
    expect(store.board.resolvedCards.get(0)).toBe(2);
    store.board.clearFlash();
    store.cards.hydrate([staysRunning, { ...becomesReview, column: 'review' }], false);
    store.board.sync();
    expect(store.board.resolvedCards.get(0)).toBe(1);
    store.board.sync();
    expect(store.board.flashSlot).toBe(0);
  });

  it('releases the hotseat back to the resolver', () => {
    localStorage.setItem('dispatcher-slots', JSON.stringify([{ type: 'manual', cardId: 1 }] satisfies SlotState[]));
    const store = makeStore([
      makeCard({ id: 1, projectId: 10, column: 'review', updatedAt: '2026-03-20T01:00:00Z' }),
      makeCard({ id: 2, projectId: 20, column: 'running', updatedAt: '2026-03-20T02:00:00Z' }),
    ]);
    store.board.releaseHotseat();
    expect(store.board.slots[0]).toEqual({ type: 'empty' });
    expect(store.board.resolvedCards.get(0)).toBe(1);
    expect(store.board.flashSlot).toBe(0);
  });
});

describe('board store wheel state', () => {
  it('derives wheel active from slot 0 and toggles by freezing and releasing the focused card', () => {
    const store = makeStore([
      makeCard({ id: 1, projectId: 10, column: 'review', updatedAt: '2026-03-20T01:00:00Z' }),
      makeCard({ id: 2, projectId: 10, column: 'review', updatedAt: '2026-03-20T02:00:00Z' }),
    ]);
    expect(store.board.wheelActive).toBe(true);
    expect(store.board.hotseatCardId).toBe(1);

    store.board.toggleWheel();
    expect(store.board.wheelActive).toBe(false);
    expect(store.board.slots[0]).toEqual({ type: 'manual', cardId: 1 });

    store.cards.hydrate(
      [
        { ...makeCard({ id: 1, projectId: 10, column: 'review' }), column: 'done' },
        makeCard({ id: 2, projectId: 10, column: 'review' }),
      ],
      false,
    );
    store.board.sync();
    expect(store.board.hotseatCardId).toBe(1);

    store.board.toggleWheel();
    expect(store.board.wheelActive).toBe(true);
    expect(store.board.slots[0]).toEqual({ type: 'empty' });
  });

  it('turns the wheel off when selecting a card into slot 0', () => {
    const store = makeStore([
      makeCard({ id: 1, projectId: 10, column: 'review' }),
      makeCard({ id: 2, projectId: 10, column: 'review' }),
    ]);
    expect(store.board.wheelActive).toBe(true);
    store.board.selectCard(2);
    expect(store.board.slots[0]).toEqual({ type: 'manual', cardId: 2 });
    expect(store.board.wheelActive).toBe(false);
  });
});
