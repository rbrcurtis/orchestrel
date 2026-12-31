// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionView } from './SessionView';
import type { Card } from '../../src/shared/ws-protocol';

const sessionStore = {
  getSession: vi.fn(),
  loadHistory: vi.fn(),
  assignCacheScope: vi.fn(),
  loadNewerHistory: vi.fn(),
  loadOlderHistory: vi.fn(),
  releaseCard: vi.fn(),
  addViewer: vi.fn(),
  removeViewer: vi.fn(),
  refreshCard: vi.fn(),
  sendMessage: vi.fn(),
  rewindLastUser: vi.fn(),
  stopSession: vi.fn(),
  getUserEchoSeq: vi.fn(() => 0),
  isDataPending: vi.fn(() => false),
  stoppingCards: new Set<number>(),
};

const cardStore = {
  getCard: vi.fn(),
  updateCard: vi.fn(),
};

const configStore = {
  providersEntriesForNode: vi.fn(() => [['chatgpt', { label: 'ChatGPT' }]]),
  getModelsForNode: vi.fn(() => [['gpt-5.5', { label: 'GPT 5.5' }]]),
  defaultModelForNode: vi.fn(() => 'gpt-5.5'),
  nodeByName: vi.fn(() => ({ name: 'local', connected: true, providers: {} })),
};

const store = {
  currentUser: { id: 1 } as { id: number } | null,
  ws: {
    connected: true,
    forceReconnect: vi.fn(),
  },
};

vi.mock('~/stores/context', () => ({
  useSessionStore: () => sessionStore,
  useCardStore: () => cardStore,
  useConfigStore: () => configStore,
  useStore: () => store,
}));

const { uploadFilesMock } = vi.hoisted(() => ({ uploadFilesMock: vi.fn() }));

vi.mock('~/lib/file-attachments', async () => {
  const actual = await vi.importActual<typeof import('~/lib/file-attachments')>('~/lib/file-attachments');
  return { ...actual, uploadFiles: uploadFilesMock };
});

vi.mock('./ContextGauge', () => ({
  ContextGauge: ({ percent, onCompact }: { percent: number | null; onCompact?: () => void }) => (
    <>
      <div data-testid="context-percent">{percent === null ? '' : percent}</div>
      {onCompact && (
        <button type="button" onClick={onCompact}>
          Compact
        </button>
      )}
    </>
  ),
}));

vi.mock('./SubagentFeed', () => ({
  SubagentFeed: () => null,
}));

vi.mock('./LazyTranscript', () => ({
  LazyTranscript: ({
    conversation,
    scrollToBottomSeq,
    editableUserIndex,
    onEditLastUser,
  }: {
    conversation: Array<{ kind: string; content?: string }>;
    scrollToBottomSeq?: number;
    editableUserIndex?: number;
    onEditLastUser?: () => void;
  }) => (
    <>
      <div data-testid="conversation" data-scroll-seq={scrollToBottomSeq ?? 0}>
        {conversation.map((entry) => (entry.kind === 'user' ? entry.content : '')).join('\n')}
      </div>
      {editableUserIndex != null && editableUserIndex >= 0 && (
        <button type="button" onClick={onEditLastUser}>
          Edit last user
        </button>
      )}
    </>
  ),
}));

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {
      /* test no-op */
    }
    unobserve() {
      /* test no-op */
    }
    disconnect() {
      /* test no-op */
    }
  };
});

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  sessionStore.stoppingCards = new Set<number>();
  store.ws.connected = true;
  store.ws.forceReconnect = vi.fn();
  uploadFilesMock.mockReset();
  configStore.getModelsForNode.mockReturnValue([['gpt-5.5', { label: 'GPT 5.5' }]]);
});

function makeCard(contextTokens: number, contextWindow: number): Card {
  return {
    id: 1011,
    title: 'subagent ui',
    description: '',
    column: 'review',
    position: 0,
    projectId: 1,
    prUrl: null,
    sessionId: '8622c811-8f13-4b6e-9046-552a33ce879b',
    worktreeBranch: null,
    sandbox: false,
    priority: false,
    sourceBranch: null,
    model: 'gpt-5.5',
    provider: 'chatgpt',
    nodeName: 'local',
    thinkingLevel: 'high',
    summarizeThreshold: 0.6,
    promptsSent: 1,
    turnsCompleted: 1,
    contextTokens,
    contextWindow,
    createdAt: '2026-04-27T00:00:00.000Z',
    updatedAt: '2026-04-27T19:59:44.564Z',
  };
}

function setDefaultState(overrides?: { card?: Partial<Card>; session?: Record<string, unknown> | undefined }) {
  const card = { ...makeCard(139030, 200000), ...overrides?.card };
  cardStore.getCard.mockReturnValue(card);

  if (overrides?.session === undefined) {
    sessionStore.getSession.mockReturnValue(undefined);
    return;
  }

  sessionStore.getSession.mockReturnValue({
    active: false,
    status: 'completed',
    sessionId: '8622c811-8f13-4b6e-9046-552a33ce879b',
    promptsSent: 1,
    turnsCompleted: 1,
    transcript: {
      conversation: [],
      subagents: new Map(),
      historyLoaded: true,
      windowChange: 'replace',
      sessionStart: undefined,
    },
    contextTokens: 139030,
    contextWindow: 200000,
    ...overrides?.session,
  });
}

function renderSessionView(props?: Partial<React.ComponentProps<typeof SessionView>>) {
  return render(
    <SessionView
      cardId={1011}
      sessionId="8622c811-8f13-4b6e-9046-552a33ce879b"
      model="gpt-5.5"
      providerID="chatgpt"
      summarizeThreshold={0.7}
      {...props}
    />,
  );
}

describe('SessionView context percent', () => {
  it('uses the full context window as the denominator', () => {
    setDefaultState({
      session: {
        contextTokens: 139030,
        contextWindow: 200000,
      },
    });

    renderSessionView();

    expect(Number(screen.getByTestId('context-percent').textContent)).toBeCloseTo(69.515);
  });

  it('shows nothing rather than the persisted card size when no live report has arrived', () => {
    setDefaultState({
      card: { contextTokens: 217115, contextWindow: 500000 },
      session: { contextTokens: null, contextWindow: null },
    });

    renderSessionView();

    expect(screen.getByTestId('context-percent').textContent).toBe('');
  });

  it('has no percentage to show when the context size is unknown', () => {
    setDefaultState({
      card: { contextTokens: 0, contextWindow: 500000 },
      session: { contextTokens: null, contextWindow: 500000 },
    });

    renderSessionView();

    expect(screen.getByTestId('context-percent').textContent).toBe('');
  });

  it('clamps context percent at 100', () => {
    setDefaultState({
      session: {
        contextTokens: 250000,
        contextWindow: 200000,
      },
    });

    renderSessionView();

    expect(Number(screen.getByTestId('context-percent').textContent)).toBe(100);
  });
});

describe('SessionView initial prompt', () => {
  it('renders the card description as the first user message', () => {
    setDefaultState({
      card: { description: 'Build the project launchpad' },
      session: {
        transcript: {
          conversation: [{ kind: 'user', content: 'Follow up prompt' }],
          subagents: new Map(),
          historyLoaded: true,
        },
      },
    });

    renderSessionView();

    const rows = (screen.getByTestId('conversation').textContent ?? '').split('\n').filter(Boolean);
    expect(rows).toEqual(['Build the project launchpad', 'Follow up prompt']);
  });

  it('does not render the description twice when history already starts with it', () => {
    setDefaultState({
      card: { description: 'Build the project launchpad' },
      session: {
        transcript: {
          conversation: [
            { kind: 'system', subtype: 'init' },
            { kind: 'user', content: 'Build the project launchpad' },
            { kind: 'user', content: 'Follow up prompt' },
          ],
          subagents: new Map(),
          historyLoaded: true,
        },
      },
    });

    renderSessionView();

    const text = screen.getByTestId('conversation').textContent ?? '';
    expect(text.match(/Build the project launchpad/g)).toHaveLength(1);
    expect(text).toContain('Follow up prompt');
  });
});

describe('SessionView last user message editing', () => {
  it('rewinds the last user turn, prefills the prompt, and sends without touching the card description', async () => {
    setDefaultState({
      card: { description: 'Initial prompt' },
      session: {
        active: true,
        status: 'running',
        transcript: {
          conversation: [
            { kind: 'user', content: 'Initial prompt', entryId: 'entry-1' },
            { kind: 'user', content: 'Follow up prompt', entryId: 'entry-2' },
          ],
          subagents: new Map(),
          historyLoaded: true,
        },
      },
    });
    sessionStore.rewindLastUser.mockResolvedValue(undefined);
    sessionStore.sendMessage.mockResolvedValue(undefined);

    renderSessionView();

    fireEvent.click(screen.getByRole('button', { name: 'Edit last user' }));

    await waitFor(() => {
      expect(sessionStore.rewindLastUser).toHaveBeenCalledWith(1011, {
        entryId: 'entry-2',
        text: 'Follow up prompt',
      });
    });
    const textarea = screen.getByPlaceholderText('Send a follow-up message...') as HTMLTextAreaElement;
    expect(textarea.value).toBe('Follow up prompt');

    fireEvent.change(textarea, { target: { value: 'Edited follow up' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    await waitFor(() => {
      expect(sessionStore.sendMessage).toHaveBeenCalledWith(1011, 'Edited follow up', undefined);
    });
    expect(cardStore.updateCard).not.toHaveBeenCalled();
  });

  it('rewinds all turns and updates the card description when editing the initial prompt', async () => {
    setDefaultState({
      card: { description: 'Initial prompt' },
      session: {
        active: true,
        status: 'running',
        transcript: {
          conversation: [{ kind: 'system', subtype: 'init' }],
          subagents: new Map(),
          historyLoaded: true,
        },
      },
    });
    sessionStore.rewindLastUser.mockResolvedValue(undefined);
    sessionStore.sendMessage.mockResolvedValue(undefined);
    cardStore.updateCard.mockResolvedValue(undefined);

    renderSessionView();

    fireEvent.click(screen.getByRole('button', { name: 'Edit last user' }));

    await waitFor(() => {
      expect(sessionStore.rewindLastUser).toHaveBeenCalledWith(1011, { initial: true });
    });
    const textarea = screen.getByPlaceholderText('Send a follow-up message...') as HTMLTextAreaElement;
    expect(textarea.value).toBe('Initial prompt');
    fireEvent.change(textarea, { target: { value: 'New initial prompt' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    await waitFor(() => {
      expect(cardStore.updateCard).toHaveBeenCalledWith({ id: 1011, description: 'New initial prompt' });
      expect(sessionStore.sendMessage).toHaveBeenCalledWith(1011, 'New initial prompt', undefined);
    });
  });
});

describe('SessionView prompt submission', () => {
  it('calls onPromptSent after a successful send', async () => {
    setDefaultState({
      card: { sessionId: null },
      session: undefined,
    });
    sessionStore.sendMessage.mockResolvedValue(undefined);
    const onPromptSent = vi.fn();

    renderSessionView({
      sessionId: null,
      onPromptSent,
    });

    fireEvent.change(screen.getByPlaceholderText('Enter a prompt to start a session...'), {
      target: { value: 'Run the ferris wheel' },
    });
    fireEvent.keyDown(screen.getByPlaceholderText('Enter a prompt to start a session...'), {
      key: 'Enter',
    });

    await waitFor(() => {
      expect(sessionStore.sendMessage).toHaveBeenCalledWith(1011, 'Run the ferris wheel', undefined);
      expect(onPromptSent).toHaveBeenCalledTimes(1);
    });
  });

  it('does not call onPromptSent when send fails', async () => {
    setDefaultState({
      card: { sessionId: null },
      session: undefined,
    });
    sessionStore.sendMessage.mockRejectedValue(new Error('send failed'));
    const onPromptSent = vi.fn();

    renderSessionView({
      sessionId: null,
      onPromptSent,
    });

    fireEvent.change(screen.getByPlaceholderText('Enter a prompt to start a session...'), {
      target: { value: 'Run the ferris wheel' },
    });
    fireEvent.keyDown(screen.getByPlaceholderText('Enter a prompt to start a session...'), {
      key: 'Enter',
    });

    await waitFor(() => {
      expect(sessionStore.sendMessage).toHaveBeenCalledWith(1011, 'Run the ferris wheel', undefined);
    });
    expect(onPromptSent).not.toHaveBeenCalled();
  });

  it('sends /compact through the same path as the typed command', async () => {
    setDefaultState({});
    sessionStore.sendMessage.mockResolvedValue(undefined);

    renderSessionView();

    fireEvent.click(screen.getByText('Compact'));

    await waitFor(() => {
      expect(sessionStore.sendMessage).toHaveBeenCalledWith(1011, '/compact', undefined);
    });
  });

  it('dispatches orchestrel:card-slept when /sleep is sent', async () => {
    setDefaultState({
      card: { sessionId: null },
      session: undefined,
    });
    sessionStore.sendMessage.mockResolvedValue(undefined);
    const onSlept = vi.fn();
    window.addEventListener('orchestrel:card-slept', onSlept);

    renderSessionView({ sessionId: null });

    fireEvent.change(screen.getByPlaceholderText('Enter a prompt to start a session...'), {
      target: { value: '/sleep 2 hours' },
    });
    fireEvent.keyDown(screen.getByPlaceholderText('Enter a prompt to start a session...'), {
      key: 'Enter',
    });

    await waitFor(() => {
      expect(sessionStore.sendMessage).toHaveBeenCalledWith(1011, '/sleep 2 hours', undefined);
      expect(onSlept).toHaveBeenCalledTimes(1);
    });
    expect((onSlept.mock.calls[0][0] as CustomEvent).detail).toEqual({ cardId: 1011 });
    window.removeEventListener('orchestrel:card-slept', onSlept);
  });

  it('does not dispatch orchestrel:card-slept for a plain prompt', async () => {
    setDefaultState({
      card: { sessionId: null },
      session: undefined,
    });
    sessionStore.sendMessage.mockResolvedValue(undefined);
    const onSlept = vi.fn();
    window.addEventListener('orchestrel:card-slept', onSlept);

    renderSessionView({ sessionId: null });

    fireEvent.change(screen.getByPlaceholderText('Enter a prompt to start a session...'), {
      target: { value: 'Run the ferris wheel' },
    });
    fireEvent.keyDown(screen.getByPlaceholderText('Enter a prompt to start a session...'), {
      key: 'Enter',
    });

    await waitFor(() => {
      expect(sessionStore.sendMessage).toHaveBeenCalledWith(1011, 'Run the ferris wheel', undefined);
    });
    expect(onSlept).not.toHaveBeenCalled();
    window.removeEventListener('orchestrel:card-slept', onSlept);
  });

  it('clears the prompt before the send promise resolves', async () => {
    setDefaultState({
      card: { sessionId: null },
      session: undefined,
    });
    let resolveSend: () => void = () => {};
    sessionStore.sendMessage.mockReturnValue(
      new Promise<void>((res) => {
        resolveSend = res;
      }),
    );

    renderSessionView({ sessionId: null });
    const textarea = screen.getByPlaceholderText<HTMLTextAreaElement>('Enter a prompt to start a session...');

    fireEvent.change(textarea, { target: { value: 'Run the ferris wheel' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    // A slow server ack must not keep the prompt in the box.
    await waitFor(() => expect(textarea.value).toBe(''));
    resolveSend();
  });

  it('restores the cleared prompt when the send fails and the field is untouched', async () => {
    setDefaultState({
      card: { sessionId: null },
      session: undefined,
    });
    sessionStore.sendMessage.mockRejectedValue(new Error('send failed'));

    renderSessionView({ sessionId: null });
    const textarea = screen.getByPlaceholderText<HTMLTextAreaElement>('Enter a prompt to start a session...');

    fireEvent.change(textarea, { target: { value: 'Run the ferris wheel' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    await waitFor(() => expect(sessionStore.sendMessage).toHaveBeenCalled());
    await waitFor(() => expect(textarea.value).toBe('Run the ferris wheel'));
  });

  it('asks the transcript to follow the prompt on every send', async () => {
    setDefaultState({
      card: { sessionId: null },
      session: undefined,
    });
    let resolveSend: () => void = () => {};
    sessionStore.sendMessage.mockReturnValue(
      new Promise<void>((res) => {
        resolveSend = res;
      }),
    );

    renderSessionView({ sessionId: null });
    const textarea = screen.getByPlaceholderText('Enter a prompt to start a session...');
    const before = screen.getByTestId('conversation').dataset.scrollSeq;

    fireEvent.change(textarea, { target: { value: 'Run the ferris wheel' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.getByTestId('conversation').dataset.scrollSeq).not.toBe(before);
    });
    resolveSend();
  });

  it('blurs the prompt textarea after a successful send by default', async () => {
    setDefaultState({
      card: { sessionId: null },
      session: undefined,
    });
    sessionStore.sendMessage.mockResolvedValue(undefined);

    renderSessionView({ sessionId: null });
    const textarea = screen.getByPlaceholderText('Enter a prompt to start a session...');

    textarea.focus();
    fireEvent.change(textarea, {
      target: { value: 'Run the ferris wheel' },
    });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    await waitFor(() => {
      expect(sessionStore.sendMessage).toHaveBeenCalledWith(1011, 'Run the ferris wheel', undefined);
      expect(document.activeElement).not.toBe(textarea);
    });
  });

  it('keeps the prompt textarea focused after a successful send when requested', async () => {
    setDefaultState({
      card: { sessionId: null },
      session: undefined,
    });
    sessionStore.sendMessage.mockResolvedValue(undefined);

    renderSessionView({
      sessionId: null,
      keepFocusAfterSend: true,
    });
    const textarea = screen.getByPlaceholderText('Enter a prompt to start a session...');

    textarea.focus();
    fireEvent.change(textarea, {
      target: { value: 'Run the ferris wheel' },
    });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    await waitFor(() => {
      expect(sessionStore.sendMessage).toHaveBeenCalledWith(1011, 'Run the ferris wheel', undefined);
      expect(document.activeElement).toBe(textarea);
    });
  });

  it('shows the spinner on submit and clears it when the server acks', async () => {
    setDefaultState({
      card: { sessionId: null },
      session: undefined,
    });
    let ack: () => void = () => {};
    sessionStore.sendMessage.mockReturnValue(
      new Promise<void>((resolve) => {
        ack = resolve;
      }),
    );

    const { container } = render(
      <SessionView cardId={1011} sessionId={null} model="gpt-5.5" providerID="chatgpt" summarizeThreshold={0.7} />,
    );
    const sendBtn = () => container.querySelector('form button[type="submit"]') as HTMLButtonElement;
    const textarea = screen.getByPlaceholderText<HTMLTextAreaElement>('Enter a prompt to start a session...');

    fireEvent.change(textarea, { target: { value: 'Run the ferris wheel' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    await waitFor(() => expect(sessionStore.sendMessage).toHaveBeenCalledTimes(1));
    expect(sendBtn().querySelector('.lucide-loader-circle')).not.toBeNull();

    ack();
    await waitFor(() => expect(sendBtn().querySelector('.lucide-loader-circle')).toBeNull());
    expect(sendBtn().querySelector('.lucide-send')).not.toBeNull();
  });

  it('spins during image upload and clears on the server ack', async () => {
    setDefaultState({
      card: { sessionId: 'session-1' },
      session: {
        active: true,
        status: 'running',
        transcript: { conversation: [], subagents: new Map(), historyLoaded: true },
      },
    });
    let finishUpload: (refs: Array<{ id: string; name: string; mimeType: string; path: string; size: number }>) => void =
      () => {};
    uploadFilesMock.mockReturnValue(
      new Promise((resolve) => {
        finishUpload = resolve;
      }),
    );
    let ack: () => void = () => {};
    sessionStore.sendMessage.mockReturnValue(
      new Promise<void>((resolve) => {
        ack = resolve;
      }),
    );

    const { container } = render(
      <SessionView cardId={1011} sessionId="session-1" model="gpt-5.5" providerID="chatgpt" summarizeThreshold={0.7} />,
    );
    const sendBtn = () => container.querySelector('form button[type="submit"]') as HTMLButtonElement;
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;

    fireEvent.change(fileInput, {
      target: { files: [new File(['bytes'], 'shot.png', { type: 'image/png' })] },
    });
    fireEvent.click(sendBtn());

    await waitFor(() => expect(uploadFilesMock).toHaveBeenCalledTimes(1));
    expect(sendBtn().querySelector('.lucide-loader-circle')).not.toBeNull();

    finishUpload([{ id: 'f1', name: 'shot.png', mimeType: 'image/png', path: '/tmp/shot.png', size: 5 }]);
    await waitFor(() => expect(sessionStore.sendMessage).toHaveBeenCalledTimes(1));
    expect(sendBtn().querySelector('.lucide-loader-circle')).not.toBeNull();

    ack();
    await waitFor(() => expect(sendBtn().querySelector('.lucide-loader-circle')).toBeNull());
  });

  it('focuses the prompt textarea when promptFocusSeq changes', async () => {
    setDefaultState();

    const { rerender } = renderSessionView({ promptFocusSeq: 1 });
    const textarea = screen.getByPlaceholderText('Enter a prompt to start a session...');

    await waitFor(() => {
      expect(document.activeElement).toBe(textarea);
    });

    rerender(
      <SessionView
        cardId={1011}
        sessionId="8622c811-8f13-4b6e-9046-552a33ce879b"
        model="gpt-5.5"
        providerID="chatgpt"
        summarizeThreshold={0.7}
        promptFocusSeq={2}
      />,
    );

    await waitFor(() => {
      expect(document.activeElement).toBe(textarea);
    });
  });
});

describe('SessionView history refresh', () => {
  it('requests the newest page whenever the view opens, even for a loaded session', () => {
    setDefaultState({ session: {} });

    renderSessionView();

    expect(sessionStore.refreshCard).toHaveBeenCalledWith(1011, '8622c811-8f13-4b6e-9046-552a33ce879b');
  });
});
