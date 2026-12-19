// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider } from '~/stores/context';
import { RootStore } from '~/stores/root-store';
import BoardLayout from './board';
import type { Card, Project } from '../../src/shared/ws-protocol';

function mockViewport(desktop: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: desktop && query === '(min-width: 1024px)',
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

beforeEach(() => {
  mockViewport(true);
  class FakeResizeObserver {
    observe = vi.fn();
    disconnect = vi.fn();
    constructor(_callback?: ResizeObserverCallback) {}
  }
  (
    globalThis as unknown as { ResizeObserver: { new (callback?: ResizeObserverCallback): FakeResizeObserver } }
  ).ResizeObserver = FakeResizeObserver;
  Element.prototype.scrollTo = vi.fn();

  localStorage.clear();
});

function makeProject(id: number, name: string): Project {
  return {
    id,
    name,
    path: `/tmp/${name.toLowerCase().replace(/\s+/g, '-')}`,
    setupCommands: '',
    isGitRepo: true,
    defaultBranch: 'main',
    defaultWorktree: false,
    defaultSandbox: false,
    defaultModel: 'sonnet',
    defaultThinkingLevel: 'high',
    providerID: 'anthropic',
    nodeName: 'local',
    color: '#f00',
    createdAt: '2026-04-24T00:00:00.000Z',
    archived: false,
  } as unknown as Project;
}

function makeCard(): Card {
  return {
    id: 7,
    title: 'Saved card',
    description: 'saved description',
    column: 'backlog',
    position: 0,
    projectId: 42,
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
    createdAt: '2026-04-24T00:00:00.000Z',
    updatedAt: '2026-04-24T00:00:00.000Z',
  };
}

function providerConfig() {
  return {
    anthropic: {
      label: 'Anthropic',
      models: { sonnet: { label: 'Sonnet', modelID: 'claude-sonnet', contextWindow: 200000 } },
    },
  };
}

const stores: RootStore[] = [];

afterEach(() => {
  for (const store of stores) store.ws.dispose();
  stores.length = 0;
});

function renderBoard(opts?: { openSavedCard?: boolean }) {
  if (opts?.openSavedCard) {
    localStorage.setItem('dispatcher-slots', JSON.stringify([{ type: 'manual', cardId: 7 }]));
  }
  const store = new RootStore();
  stores.push(store);
  store.subscribe = vi.fn();
  (store.ws as unknown as { emit: (e: string, d: unknown) => Promise<unknown> }).emit = vi
    .fn()
    .mockResolvedValue(undefined);
  store.projects.hydrate([makeProject(42, 'Orchestrel')]);
  store.config.hydrateNodes([{ name: 'local', connected: true, providers: providerConfig() }]);

  if (opts?.openSavedCard) {
    store.cards.hydrate([makeCard()], true);
  }

  render(
    <StoreProvider store={store}>
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<BoardLayout />} />
          <Route path="*" element={<div />} />
        </Routes>
      </MemoryRouter>
    </StoreProvider>,
  );

  return { store };
}

function keyDown(target: EventTarget, init: KeyboardEventInit) {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(e);
  });
  return e;
}

describe('Board new card shortcuts', () => {
  it('opens new card panel with Cmd+N and prevents the browser new-window default', () => {
    renderBoard();

    const e = keyDown(document.body, { key: 'n', metaKey: true });

    expect(e.defaultPrevented).toBe(true);
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
  });

  it('opens new card panel with Ctrl+N and prevents the browser new-window default', () => {
    renderBoard();

    const e = keyDown(document.body, { key: 'n', ctrlKey: true });

    expect(e.defaultPrevented).toBe(true);
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
  });

  it('ignores key repeat for Cmd+N', () => {
    renderBoard();

    keyDown(document.body, { key: 'n', metaKey: true });
    const repeat = keyDown(document.body, { key: 'n', metaKey: true, repeat: true });

    expect(repeat.defaultPrevented).toBe(false);
    expect(screen.getAllByRole('button', { name: 'Save' })).toHaveLength(1);
  });

  it('opens new card panel from a closed new-card state when focus is already in an editor field', () => {
    renderBoard({ openSavedCard: true });
    const editor = screen.getByPlaceholderText('Add a description...');
    editor.focus();

    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();

    const e = keyDown(editor, { key: 'n', metaKey: true });

    expect(e.defaultPrevented).toBe(true);
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
  });

  it('does not hijack the search shortcut while focus is in an editor field', () => {
    renderBoard({ openSavedCard: true });
    const editor = screen.getByPlaceholderText('Add a description...');
    editor.focus();

    const e = keyDown(editor, { key: '?' });

    expect(e.defaultPrevented).toBe(false);
    expect(editor).toBe(document.activeElement);
  });
});

function stubCardUpdateEcho(store: RootStore) {
  (store.ws as unknown as { emit: (e: string, d: unknown) => Promise<unknown> }).emit = vi
    .fn()
    .mockImplementation((event: string, data: { id?: number } & Partial<Card>) => {
      if (event === 'card:update' && data.id != null) {
        const card = store.cards.getCard(data.id);
        return Promise.resolve(card ? { ...card, ...data } : undefined);
      }
      return Promise.resolve(undefined);
    });
}

function reviewCard(id: number, updatedAt: string): Card {
  return { ...makeCard(), id, title: `Card ${id}`, column: 'review', updatedAt, sessionId: `sess-${id}` };
}

describe('ferris wheel prompt focus', () => {
  it('focuses the new card prompt when the hotseat rotates after a send', async () => {
    const { store } = renderBoard();

    act(() => {
      store.cards.hydrate([reviewCard(1, '2026-04-24T00:00:00.000Z'), reviewCard(2, '2026-04-25T00:00:00.000Z')], true);
    });

    const textarea = await screen.findByPlaceholderText('Enter a prompt to start a session...');
    await waitFor(() => expect(document.activeElement).toBe(textarea));
    expect(screen.getByText('Card 1')).toBeTruthy();

    fireEvent.blur(textarea);

    act(() => {
      store.cards.hydrate(
        [
          { ...reviewCard(1, '2026-04-24T00:00:00.000Z'), column: 'running' },
          reviewCard(2, '2026-04-25T00:00:00.000Z'),
        ],
        true,
      );
    });

    await waitFor(() => {
      expect(screen.getByText('Card 2')).toBeTruthy();
      expect(screen.queryByText('Card 1')).toBeNull();
      expect(document.activeElement).toBe(textarea);
    });
  });

  it('keeps a focused review card stably selected while the wheel turns', async () => {
    const { store } = renderBoard();

    act(() => {
      store.cards.hydrate([reviewCard(1, '2026-04-24T00:00:00.000Z')], true);
    });

    const textarea = await screen.findByPlaceholderText('Enter a prompt to start a session...');
    await waitFor(() => expect(document.activeElement).toBe(textarea));

    act(() => {
      store.cards.hydrate(
        [
          { ...reviewCard(1, '2026-04-24T00:00:00.000Z'), column: 'running' },
          reviewCard(2, '2026-04-25T00:00:00.000Z'),
        ],
        true,
      );
    });

    await waitFor(() => {
      expect(screen.getByText('Card 1')).toBeTruthy();
      expect(screen.queryByText('Card 2')).toBeNull();
    });
  });

  it('does not focus a presented running card', async () => {
    const { store } = renderBoard();

    act(() => {
      store.cards.hydrate([{ ...reviewCard(1, '2026-04-24T00:00:00.000Z'), column: 'running' }], true);
    });

    const textarea = await screen.findByPlaceholderText('Enter a prompt to start a session...');
    await waitFor(() => {
      expect(screen.getByText('Card 1')).toBeTruthy();
      expect(document.activeElement).not.toBe(textarea);
    });
  });

  it('keeps a now-running card unfocused when the wheel keeps it', async () => {
    const { store } = renderBoard();

    act(() => {
      store.cards.hydrate([reviewCard(1, '2026-04-24T00:00:00.000Z')], true);
    });

    const textarea = await screen.findByPlaceholderText('Enter a prompt to start a session...');
    await waitFor(() => expect(document.activeElement).toBe(textarea));

    fireEvent.change(textarea, { target: { value: 'go' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(document.activeElement).not.toBe(textarea));

    act(() => {
      store.cards.hydrate([{ ...reviewCard(1, '2026-04-24T00:00:00.000Z'), column: 'running', promptsSent: 1 }], true);
    });

    await waitFor(() => {
      expect(store.cards.getCard(1)?.column).toBe('running');
      expect(document.activeElement).not.toBe(textarea);
    });
  });

  it('moves the focused card to done with Ctrl+D and re-enters the ferris wheel', async () => {
    const { store } = renderBoard();
    stubCardUpdateEcho(store);

    act(() => {
      store.cards.hydrate([reviewCard(1, '2026-04-24T00:00:00.000Z'), reviewCard(2, '2026-04-25T00:00:00.000Z')], true);
    });

    const textarea = await screen.findByPlaceholderText('Enter a prompt to start a session...');
    await waitFor(() => expect(document.activeElement).toBe(textarea));

    fireEvent.keyDown(textarea, { key: 'd', ctrlKey: true });

    await waitFor(() => {
      expect(store.cards.getCard(1)?.column).toBe('done');
      expect(screen.getByText('Card 2')).toBeTruthy();
      expect(screen.queryByText('Card 1')).toBeNull();
    });
    await waitFor(() => expect(document.activeElement?.tagName).toBe('TEXTAREA'));
  });

  it('moves the focused card to archive with Ctrl+A', async () => {
    const { store } = renderBoard();
    stubCardUpdateEcho(store);

    act(() => {
      store.cards.hydrate([reviewCard(1, '2026-04-24T00:00:00.000Z')], true);
    });

    const textarea = await screen.findByPlaceholderText('Enter a prompt to start a session...');
    await waitFor(() => expect(document.activeElement).toBe(textarea));

    fireEvent.keyDown(textarea, { key: 'a', ctrlKey: true });

    await waitFor(() => expect(store.cards.getCard(1)?.column).toBe('archive'));
    await waitFor(() => {
      expect(screen.queryByText('Card 1')).toBeNull();
      expect(screen.getByText('Select a card')).toBeTruthy();
    });
  });

  it('does not hijack Cmd+A so select-all keeps working on Mac', async () => {
    const { store } = renderBoard();
    stubCardUpdateEcho(store);

    act(() => {
      store.cards.hydrate([reviewCard(1, '2026-04-24T00:00:00.000Z')], true);
    });

    const textarea = await screen.findByPlaceholderText('Enter a prompt to start a session...');
    await waitFor(() => expect(document.activeElement).toBe(textarea));

    const e = keyDown(textarea, { key: 'a', metaKey: true });

    expect(e.defaultPrevented).toBe(false);
    expect(store.cards.getCard(1)?.column).toBe('review');
    expect(screen.getByText('Card 1')).toBeTruthy();
  });

  it('Escape from the focused prompt blurs the prompt and keeps the current card', async () => {
    const { store } = renderBoard();

    act(() => {
      store.cards.hydrate(
        [
          reviewCard(1, '2026-04-24T00:00:00.000Z'),
          { ...reviewCard(2, '2026-04-25T00:00:00.000Z'), column: 'running' },
        ],
        true,
      );
    });

    const textarea = await screen.findByPlaceholderText('Enter a prompt to start a session...');
    await waitFor(() => expect(document.activeElement).toBe(textarea));
    expect(screen.getByText('Card 1')).toBeTruthy();

    fireEvent.keyDown(textarea, { key: 'Escape' });

    await waitFor(() => {
      expect(screen.getByText('Card 1')).toBeTruthy();
      expect(screen.queryByText('Card 2')).toBeNull();
      expect(document.activeElement?.tagName).not.toBe('TEXTAREA');
    });
  });

  it('desktop: wheel starts on, and turning it off keeps the focused card', async () => {
    const { store } = renderBoard();

    act(() => {
      store.cards.hydrate([reviewCard(1, '2026-04-24T00:00:00.000Z'), reviewCard(2, '2026-04-25T00:00:00.000Z')], true);
    });

    const button = await screen.findByTitle('Ferris wheel');
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.className).toContain('text-primary');
    expect(button.className).toContain('bg-primary/10');
    expect(button.className).toContain('border-primary/35');
    await waitFor(() => expect(screen.getByText('Card 1')).toBeTruthy());
    if (document.activeElement instanceof HTMLElement) fireEvent.blur(document.activeElement);

    fireEvent.click(button);
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(button.className).not.toContain('text-primary');

    act(() => {
      store.cards.hydrate(
        [
          { ...reviewCard(1, '2026-04-24T00:00:00.000Z'), column: 'running' },
          reviewCard(2, '2026-04-25T00:00:00.000Z'),
        ],
        true,
      );
    });

    await waitFor(() => {
      expect(screen.getByText('Card 1')).toBeTruthy();
      expect(screen.queryByText('Card 2')).toBeNull();
    });

    fireEvent.click(button);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    act(() => {
      store.cards.hydrate(
        [
          { ...reviewCard(1, '2026-04-24T00:00:00.000Z'), column: 'done' },
          reviewCard(2, '2026-04-25T00:00:00.000Z'),
        ],
        true,
      );
    });
    await waitFor(() => expect(screen.getByText('Card 2')).toBeTruthy());
  });

  it('desktop: clicking a card turns off the wheel icon and focuses that card', async () => {
    const { store } = renderBoard();

    act(() => {
      store.cards.hydrate([reviewCard(1, '2026-04-24T00:00:00.000Z'), reviewCard(2, '2026-04-25T00:00:00.000Z')], true);
    });

    const button = await screen.findByTitle('Ferris wheel');
    await waitFor(() => expect(screen.getByText('Card 1')).toBeTruthy());
    expect(button.getAttribute('aria-pressed')).toBe('true');

    act(() => {
      window.dispatchEvent(new CustomEvent('orchestrel:focus-card', { detail: { cardId: 2 } }));
    });

    await waitFor(() => {
      expect(screen.getByText('Card 2')).toBeTruthy();
      expect(screen.queryByText('Card 1')).toBeNull();
    });
    expect(button.getAttribute('aria-pressed')).toBe('false');
  });

  it('mobile: starts with the wheel off, activates it with the icon, and closes deactivated', async () => {
    mockViewport(false);
    const { store } = renderBoard();

    act(() => {
      store.cards.hydrate([reviewCard(1, '2026-04-24T00:00:00.000Z'), reviewCard(2, '2026-04-25T00:00:00.000Z')], true);
    });

    const overlay = () => document.querySelector('.z-40');
    const button = await screen.findByTitle('Ferris wheel');
    await waitFor(() => expect(store.board.wheelActive).toBe(false));
    expect(button.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(button);
    await waitFor(() => expect(overlay()?.textContent).toContain('Card 1'));
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(store.board.wheelActive).toBe(true);

    if (document.activeElement instanceof HTMLElement) fireEvent.blur(document.activeElement);
    act(() => {
      store.cards.hydrate(
        [
          { ...reviewCard(1, '2026-04-24T00:00:00.000Z'), column: 'done' },
          reviewCard(2, '2026-04-25T00:00:00.000Z'),
        ],
        true,
      );
    });
    await waitFor(() => expect(overlay()?.textContent).toContain('Card 2'));

    const closeButton = overlay()?.querySelector('svg.lucide-x')?.closest('button');
    if (!(closeButton instanceof HTMLElement)) throw new Error('close button not found');
    fireEvent.click(closeButton);
    await waitFor(() => expect(overlay()).toBeNull());
    expect(store.board.wheelActive).toBe(false);
    expect(button.getAttribute('aria-pressed')).toBe('false');
  });

  it('mobile: opening a specific card keeps the wheel off and stays on that card', async () => {
    mockViewport(false);
    const { store } = renderBoard();

    act(() => {
      store.cards.hydrate([reviewCard(1, '2026-04-24T00:00:00.000Z'), reviewCard(2, '2026-04-25T00:00:00.000Z')], true);
    });

    const button = await screen.findByTitle('Ferris wheel');
    const overlay = () => document.querySelector('.z-40');
    await waitFor(() => expect(store.board.wheelActive).toBe(false));

    act(() => {
      window.dispatchEvent(new CustomEvent('orchestrel:focus-card', { detail: { cardId: 2 } }));
    });
    await waitFor(() => expect(overlay()?.textContent).toContain('Card 2'));
    expect(store.board.wheelActive).toBe(false);
    expect(button.getAttribute('aria-pressed')).toBe('false');

    if (document.activeElement instanceof HTMLElement) fireEvent.blur(document.activeElement);
    const textarea = overlay()?.querySelector('textarea');
    if (!(textarea instanceof HTMLTextAreaElement)) throw new Error('prompt textarea not found');
    fireEvent.change(textarea, { target: { value: 'go' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    act(() => {
      store.cards.hydrate(
        [
          reviewCard(1, '2026-04-24T00:00:00.000Z'),
          { ...reviewCard(2, '2026-04-25T00:00:00.000Z'), column: 'running' },
        ],
        true,
      );
    });
    await waitFor(() => expect(store.cards.getCard(2)?.column).toBe('running'));
    expect(overlay()?.textContent).toContain('Card 2');
    expect(overlay()?.textContent).not.toContain('Card 1');
    expect(store.board.wheelActive).toBe(false);

    const closeButton = overlay()?.querySelector('svg.lucide-x')?.closest('button');
    if (!(closeButton instanceof HTMLElement)) throw new Error('close button not found');
    fireEvent.click(closeButton);
    await waitFor(() => expect(overlay()).toBeNull());
    expect(store.board.wheelActive).toBe(false);
  });

  it('mobile: /sleep closes the session window when the wheel is off', async () => {
    mockViewport(false);
    const { store } = renderBoard();

    act(() => {
      store.cards.hydrate([reviewCard(1, '2026-04-24T00:00:00.000Z'), reviewCard(2, '2026-04-25T00:00:00.000Z')], true);
    });

    const overlay = () => document.querySelector('.z-40');
    await screen.findByTitle('Ferris wheel');
    await waitFor(() => expect(store.board.wheelActive).toBe(false));

    act(() => {
      window.dispatchEvent(new CustomEvent('orchestrel:focus-card', { detail: { cardId: 2 } }));
    });
    await waitFor(() => expect(overlay()?.textContent).toContain('Card 2'));

    act(() => {
      window.dispatchEvent(new CustomEvent('orchestrel:card-slept', { detail: { cardId: 2 } }));
    });

    await waitFor(() => expect(overlay()).toBeNull());
    expect(store.board.wheelActive).toBe(false);
  });

  it('mobile: /sleep keeps the wheel engaged and advances to the next card', async () => {
    mockViewport(false);
    const { store } = renderBoard();

    act(() => {
      store.cards.hydrate([reviewCard(1, '2026-04-24T00:00:00.000Z'), reviewCard(2, '2026-04-25T00:00:00.000Z')], true);
    });

    const overlay = () => document.querySelector('.z-40');
    const button = await screen.findByTitle('Ferris wheel');
    await waitFor(() => expect(store.board.wheelActive).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(overlay()?.textContent).toContain('Card 1'));
    expect(store.board.wheelActive).toBe(true);

    act(() => {
      store.cards.hydrate(
        [
          { ...reviewCard(1, '2026-04-24T00:00:00.000Z'), column: 'ready' },
          reviewCard(2, '2026-04-25T00:00:00.000Z'),
        ],
        true,
      );
      window.dispatchEvent(new CustomEvent('orchestrel:card-slept', { detail: { cardId: 1 } }));
    });

    await waitFor(() => expect(overlay()?.textContent).toContain('Card 2'));
    expect(store.board.wheelActive).toBe(true);
  });

  it('mobile: archiving closes the session window when the wheel is off', async () => {
    mockViewport(false);
    const { store } = renderBoard();

    act(() => {
      store.cards.hydrate([reviewCard(1, '2026-04-24T00:00:00.000Z')], true);
    });

    const overlay = () => document.querySelector('.z-40');
    await screen.findByTitle('Ferris wheel');
    await waitFor(() => expect(store.board.wheelActive).toBe(false));

    act(() => {
      window.dispatchEvent(new CustomEvent('orchestrel:focus-card', { detail: { cardId: 1 } }));
    });
    await waitFor(() => expect(overlay()?.textContent).toContain('Card 1'));

    act(() => {
      store.cards.hydrate([{ ...reviewCard(1, '2026-04-24T00:00:00.000Z'), column: 'archive' }], true);
    });

    await waitFor(() => expect(overlay()).toBeNull());
  });

  it('mobile: archiving keeps the wheel engaged and advances to the next card', async () => {
    mockViewport(false);
    const { store } = renderBoard();

    act(() => {
      store.cards.hydrate([reviewCard(1, '2026-04-24T00:00:00.000Z'), reviewCard(2, '2026-04-25T00:00:00.000Z')], true);
    });

    const overlay = () => document.querySelector('.z-40');
    const button = await screen.findByTitle('Ferris wheel');
    await waitFor(() => expect(store.board.wheelActive).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(overlay()?.textContent).toContain('Card 1'));
    expect(store.board.wheelActive).toBe(true);

    act(() => {
      store.cards.hydrate(
        [
          { ...reviewCard(1, '2026-04-24T00:00:00.000Z'), column: 'archive' },
          reviewCard(2, '2026-04-25T00:00:00.000Z'),
        ],
        true,
      );
    });
    await waitFor(() => expect(overlay()?.textContent).toContain('Card 2'));
    expect(store.board.wheelActive).toBe(true);
  });

  it('mobile: sending a prompt with the wheel active advances to the next card', async () => {
    mockViewport(false);
    const { store } = renderBoard();

    act(() => {
      store.cards.hydrate([reviewCard(1, '2026-04-24T00:00:00.000Z'), reviewCard(2, '2026-04-25T00:00:00.000Z')], true);
    });

    const overlay = () => document.querySelector('.z-40');
    const button = await screen.findByTitle('Ferris wheel');
    await waitFor(() => expect(store.board.wheelActive).toBe(false));

    fireEvent.click(button);
    await waitFor(() => expect(overlay()?.textContent).toContain('Card 1'));
    if (document.activeElement instanceof HTMLElement) fireEvent.blur(document.activeElement);

    const textarea = overlay()?.querySelector('textarea');
    if (!(textarea instanceof HTMLTextAreaElement)) throw new Error('prompt textarea not found');
    fireEvent.change(textarea, { target: { value: 'go' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    act(() => {
      store.cards.hydrate(
        [
          { ...reviewCard(1, '2026-04-24T00:00:00.000Z'), column: 'running' },
          reviewCard(2, '2026-04-25T00:00:00.000Z'),
        ],
        true,
      );
    });
    await waitFor(() => expect(store.cards.getCard(1)?.column).toBe('running'));
    await waitFor(() => expect(overlay()?.textContent).toContain('Card 2'));
    expect(store.board.wheelActive).toBe(true);
    expect(button.getAttribute('aria-pressed')).toBe('false');

    const closeButton = overlay()?.querySelector('svg.lucide-x')?.closest('button');
    if (!(closeButton instanceof HTMLElement)) throw new Error('close button not found');
    fireEvent.click(closeButton);
    await waitFor(() => expect(overlay()).toBeNull());
    expect(store.board.wheelActive).toBe(false);
  });
});
