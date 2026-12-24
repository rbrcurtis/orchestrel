import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { observer } from 'mobx-react-lite';
import { Send, Square, Play, AlertCircle, X, WifiOff, Loader2 } from 'lucide-react';
import { Button } from '~/components/ui/button';
import { Textarea } from '~/components/ui/textarea';
import { Badge } from '~/components/ui/badge';
import { ContextGauge } from './ContextGauge';
import { SubagentFeed } from './SubagentFeed';
import { LazyTranscript } from './LazyTranscript';
import { useSessionStore, useCardStore, useConfigStore, useStore } from '~/stores/context';
import type { FileRef } from '../../src/shared/ws-protocol';
import { parseAppCommands } from '../../src/shared/slash-commands';
import { withTurnDividers } from '~/lib/turn-dividers';
import type { ConversationEntry } from '~/lib/message-accumulator';
import { formatEntryTime } from '~/lib/entry-time';
import { deriveSessionError } from '~/lib/derive-session-error';
import { FileAttachments, FilePickerButton } from './FileAttachments';
import { uploadFiles } from '~/lib/file-attachments';
import { TYPE_FOCUS_EVENT, type TypeFocusDetail } from '~/lib/type-focus';

/** Stable empty conversation so memoised derivations keep their identity. */
const NO_CONVERSATION: ConversationEntry[] = [];

type Props = {
  cardId: number;
  sessionId?: string | null;
  accentColor?: string | null;
  model: string;
  providerID: string;
  thinkingLevel?: string;
  summarizeThreshold: number;
  onPromptSent?: () => void;
  promptFocusSeq?: number | null;
  keepFocusAfterSend?: boolean;
};

export const SessionView = observer(function SessionView({
  cardId,
  sessionId,
  accentColor,
  model,
  providerID,
  thinkingLevel = 'high',
  summarizeThreshold,
  onPromptSent,
  promptFocusSeq,
  keepFocusAfterSend = false,
}: Props) {
  const sessionStore = useSessionStore();
  const cardStore = useCardStore();
  const config = useConfigStore();
  const root = useStore();

  const session = sessionStore.getSession(cardId);
  const card = cardStore.getCard(cardId);
  const transcript = session?.transcript;
  const conversation = transcript?.conversation ?? NO_CONVERSATION;
  const initialPrompt = card?.description.trim() ?? '';
  const firstUserEntry = conversation.find((entry) => entry.kind === 'user');
  const historyStartsWithPrompt = firstUserEntry?.content.trim() === initialPrompt;
  const cardCreatedAt = card?.createdAt;
  const [editingInitialPrompt, setEditingInitialPrompt] = useState(false);
  const syntheticInitialPrompt = !!initialPrompt && !historyStartsWithPrompt;
  const visibleConversation = useMemo(
    () => {
      const entries: ConversationEntry[] = [];
      if (syntheticInitialPrompt && !editingInitialPrompt) {
        entries.push({
          kind: 'user',
          content: initialPrompt,
          timestamp: cardCreatedAt ? new Date(cardCreatedAt).getTime() : undefined,
        });
      }
      entries.push(...conversation);
      return entries;
    },
    [syntheticInitialPrompt, editingInitialPrompt, initialPrompt, conversation, cardCreatedAt],
  );
  const transcriptConversation = useMemo(() => withTurnDividers(visibleConversation), [visibleConversation]);
  const lastUserIndex = useMemo(() => {
    for (let i = visibleConversation.length - 1; i >= 0; i--) {
      if (visibleConversation[i]?.kind === 'user') return i;
    }
    return -1;
  }, [visibleConversation]);
  const lastUserEntry = lastUserIndex >= 0 ? visibleConversation[lastUserIndex] : undefined;
  const syntheticTarget = syntheticInitialPrompt && lastUserIndex === 0;
  const editableUserIndex = useMemo(() => {
    if (!lastUserEntry) return -1;
    for (let i = transcriptConversation.length - 1; i >= 0; i--) {
      if (transcriptConversation[i] === lastUserEntry) return i;
    }
    return -1;
  }, [transcriptConversation, lastUserEntry]);
  const sessionStart = transcript?.sessionStart;
  const hasInitRecord = conversation.some((entry) => entry.kind === 'system' && entry.subtype === 'init');
  const sessionStartTime = formatEntryTime(sessionStart?.timestamp);
  const sessionStartRow = sessionStart && !hasInitRecord && (
    <div className="flex items-center gap-2 my-2 text-[11px] text-muted-foreground min-w-0 overflow-hidden">
      <div className="flex-1 border-t border-border shrink min-w-2" />
      <span className="shrink-0 whitespace-nowrap">
        Session started · {sessionStart.model}
        {sessionStartTime ? ` · ${sessionStartTime}` : ''}
      </span>
      <div className="flex-1 border-t border-border shrink min-w-2" />
    </div>
  );
  const sessionActive = session?.active ?? false;
  const sessionStatus = session?.status ?? 'completed';
  const activeSessionId = session?.sessionId ?? sessionId ?? null;
  const contextTokens = session?.contextTokens ?? null;
  const contextWindow = session?.contextWindow ?? null;
  const subagents = transcript?.subagents ?? new Map();

  const isStopping = sessionStore.stoppingCards.has(cardId);

  const nodeOffline = !!card && !config.nodeByName(card.nodeName)?.connected;

  const [sendError, setSendError] = useState<string | null>(null);
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const [isStarting, setIsStarting] = useState(false);
  const [sendPending, setSendPending] = useState(false);
  const pendingBaseline = useRef<{ echoSeq: number; cardUpdatedAt: string | null; prompt: boolean } | null>(null);
  const prevConvLen = useRef(0);
  const [compacted, setCompacted] = useState(false);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const [scrollToBottomSeq, setScrollToBottomSeq] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [promptPrefill, setPromptPrefill] = useState<{ text: string } | null>(null);
  const pendingRewind = useRef<Promise<void> | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const mouseDownPos = useRef<{ x: number; y: number } | null>(null);

  const isStreaming = sessionActive || isStarting;
  const sendButtonBusy = sendPending || isStarting || sessionStore.isDataPending(cardId);

  useEffect(() => {
    sessionStore.addViewer(cardId);
    let registered = true;
    const sync = (visible: boolean) => {
      if (visible === registered) return;
      registered = visible;
      if (visible) {
        sessionStore.addViewer(cardId);
        sessionStore.refreshCard(cardId);
      } else {
        sessionStore.removeViewer(cardId);
      }
    };
    const el = panelRef.current;
    const observer =
      el && typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver((entries) => sync(entries.some((e) => e.isIntersecting)), { threshold: 0 })
        : null;
    if (el && observer) observer.observe(el);
    return () => {
      observer?.disconnect();
      if (registered) sessionStore.removeViewer(cardId);
    };
  }, [cardId]);

  const refreshedKey = useRef<string | null>(null);
  useEffect(() => {
    if (!root.currentUser) return;
    if (activeSessionId && card) {
      sessionStore.assignCacheScope(cardId, {
        userId: root.currentUser.id,
        nodeName: card.nodeName,
        sessionId: activeSessionId,
      });
    }
    const key = `${cardId}:${activeSessionId ?? ''}:${card?.nodeName ?? ''}`;
    if (refreshedKey.current === key) return;
    refreshedKey.current = key;
    sessionStore.refreshCard(cardId, activeSessionId);
  }, [cardId, activeSessionId, root.currentUser?.id, card?.nodeName]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') sessionStore.refreshCard(cardId);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [cardId]);

  useEffect(() => {
    return () => {
      sessionStore.releaseCard(cardId);
    };
  }, [cardId]);

  useEffect(() => {
    setSendError(null);
    setDismissedError(null);
    setIsStarting(false);
    setSendPending(false);
    pendingBaseline.current = null;
    setCompacted(false);
    prevConvLen.current = 0;
    setEditingInitialPrompt(false);
    setPromptPrefill(null);
    pendingRewind.current = null;
  }, [cardId]);

  useEffect(() => {
    if (promptFocusSeq == null) return;
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [promptFocusSeq]);

  useEffect(() => {
    if (
      sessionStatus === 'running' ||
      sessionStatus === 'completed' ||
      sessionStatus === 'errored' ||
      sessionStatus === 'stopped'
    ) {
      setIsStarting(false);
    }
  }, [sessionStatus]);

  const sessionError = deriveSessionError(conversation, sessionStatus);
  const notification = sendError ?? (sessionError === dismissedError ? null : sessionError);

  useEffect(() => {
    const len = conversation.length;
    if (len === 0) {
      prevConvLen.current = 0;
      return;
    }
    const last = conversation[len - 1];
    if (last.kind === 'compact') {
      setCompacted(true);
      setTimeout(() => setCompacted(false), 600);
    }
    prevConvLen.current = len;
  }, [conversation.length]);

  const contextPercent =
    contextTokens !== null && contextWindow !== null ? Math.min(100, (contextTokens / contextWindow) * 100) : null;

  function handleEditLastUser() {
    if (!lastUserEntry || lastUserEntry.kind !== 'user') return;
    const initial = syntheticTarget || lastUserEntry.content.trim() === initialPrompt;
    setSendError(null);
    setEditingInitialPrompt(initial);
    setPromptPrefill({ text: lastUserEntry.content });
    const target = syntheticTarget
      ? { initial: true }
      : { entryId: lastUserEntry.entryId, text: lastUserEntry.content };
    const pending = sessionStore.rewindLastUser(cardId, target);
    pendingRewind.current = pending;
    void pending.catch((err: unknown) => {
      pendingRewind.current = null;
      setEditingInitialPrompt(false);
      setSendError(err instanceof Error ? err.message : String(err));
    });
  }

  async function handleSend(message: string, files?: FileRef[]) {
    setSendError(null);
    setScrollToBottomSeq((n) => n + 1);
    const rewind = pendingRewind.current;
    if (rewind) {
      try {
        await rewind;
      } catch {
        return false;
      }
      pendingRewind.current = null;
    }
    const { text, action } = parseAppCommands(message);
    const prompt = action !== 'delete' && action !== 'sleep' && (text.trim().length > 0 || (files?.length ?? 0) > 0);
    if (editingInitialPrompt) {
      setSendPending(true);
      try {
        await cardStore.updateCard({ id: cardId, description: message });
      } catch (err) {
        setSendError(err instanceof Error ? err.message : String(err));
        setSendPending(false);
        return false;
      }
    }
    pendingBaseline.current = {
      echoSeq: sessionStore.getUserEchoSeq(cardId),
      cardUpdatedAt: cardStore.getCard(cardId)?.updatedAt ?? null,
      prompt,
    };
    setSendPending(true);
    try {
      await sessionStore.sendMessage(cardId, message, files);
      setEditingInitialPrompt(false);
      return true;
    } catch (err) {
      setSendError(err instanceof Error ? err.message : String(err));
      pendingBaseline.current = null;
      setSendPending(false);
      return false;
    }
  }

  const cardUpdatedAt = card?.updatedAt ?? null;
  const echoSeq = sessionStore.getUserEchoSeq(cardId);
  useEffect(() => {
    const b = pendingBaseline.current;
    if (!sendPending || b === null) return;
    const arrived =
      notification != null ||
      (b.cardUpdatedAt !== null && cardUpdatedAt === null) ||
      (b.prompt ? echoSeq > b.echoSeq : cardUpdatedAt !== b.cardUpdatedAt);
    if (arrived) {
      pendingBaseline.current = null;
      setSendPending(false);
    }
  }, [sendPending, echoSeq, cardUpdatedAt, notification]);

  useEffect(() => {
    if (!sendPending) return;
    const id = setTimeout(() => setSendPending(false), 15_000);
    return () => clearTimeout(id);
  }, [sendPending]);

  function handleStop() {
    sessionStore.stopSession(cardId);
    setIsStarting(false);
  }

  async function handleUpdateCard(data: {
    model?: string;
    provider?: string;
    thinkingLevel?: 'off' | 'low' | 'medium' | 'high' | 'adaptive';
    summarizeThreshold?: number;
  }) {
    await cardStore.updateCard({ id: cardId, ...data });
  }

  function handlePanelMouseDown(e: React.MouseEvent) {
    mouseDownPos.current = { x: e.clientX, y: e.clientY };
  }

  function handlePanelClick(e: React.MouseEvent) {
    if (e.detail !== 1) return;
    const down = mouseDownPos.current;
    mouseDownPos.current = null;
    if (!down) return;
    const dx = e.clientX - down.x;
    const dy = e.clientY - down.y;
    if (dx * dx + dy * dy > 25) return;
    const target = e.target as HTMLElement;
    if (target.closest('button, a, select, input, textarea, [role="button"], [data-interactive]')) return;
    textareaRef.current?.focus();
  }

  const handleShowScrollButtonChange = useCallback((show: boolean) => {
    setShowScrollBtn(show);
  }, []);

  return (
    <div
      ref={panelRef}
      className="flex flex-col flex-1 min-h-0 min-w-0 max-w-full overflow-hidden border-t border-border"
      onMouseDown={handlePanelMouseDown}
      onClick={handlePanelClick}
    >
      <LazyTranscript
        cardId={cardId}
        conversation={transcriptConversation}
        projection={transcript}
        topRow={sessionStartRow}
        onLoadNewerHistory={() => sessionStore.loadNewerHistory(cardId)}
        onLoadOlderHistory={() => sessionStore.loadOlderHistory(cardId)}
        accentColor={accentColor}
        showScrollButton={showScrollBtn}
        onShowScrollButtonChange={handleShowScrollButtonChange}
        scrollToBottomSeq={scrollToBottomSeq}
        editableUserIndex={editableUserIndex}
        onEditLastUser={handleEditLastUser}
      />

      {/* Status bar — above prompt input */}
      {(isStreaming || visibleConversation.length > 0) && (
        <div className="flex items-center gap-2 px-3 py-1.5 bg-muted border-t border-border shrink-0 min-w-0 overflow-hidden">
          <StatusBadge status={isStarting && sessionStatus !== 'running' ? 'starting' : sessionStatus} />
          {nodeOffline && (
            <span className="text-[11px] text-amber-500 shrink-0" title={`Node ${card?.nodeName} is offline`}>
              node offline / reconnecting
            </span>
          )}

          <select
            value={providerID}
            disabled={nodeOffline}
            onChange={(e) => {
              const newProvider = e.target.value;
              const defaultModel = config.defaultModelForNode(card?.nodeName ?? '', newProvider);
              handleUpdateCard({
                provider: newProvider,
                model: defaultModel,
                ...config.modelDefaultsForNode(card?.nodeName ?? '', newProvider, defaultModel),
              });
            }}
            className="text-[11px] bg-transparent text-muted-foreground border-none outline-none cursor-pointer hover:text-foreground w-auto truncate disabled:cursor-not-allowed disabled:opacity-50"
          >
            {config.providersEntriesForNode(card?.nodeName ?? '').map(([id, p]) => (
              <option key={id} value={id}>
                {p.label}
              </option>
            ))}
          </select>
          <select
            value={model}
            disabled={nodeOffline}
            onChange={(e) =>
              handleUpdateCard({
                model: e.target.value,
                ...config.modelDefaultsForNode(card?.nodeName ?? '', providerID, e.target.value),
              })
            }
            className="text-[11px] bg-transparent text-muted-foreground border-none outline-none cursor-pointer hover:text-foreground w-auto truncate disabled:cursor-not-allowed disabled:opacity-50"
          >
            {config.getModelsForNode(card?.nodeName ?? '', providerID).map(([alias, m]) => (
              <option key={alias} value={alias}>
                {m.label}
              </option>
            ))}
          </select>
          <select
            value={String(summarizeThreshold)}
            disabled={nodeOffline}
            onChange={(e) => handleUpdateCard({ summarizeThreshold: parseFloat(e.target.value) })}
            className="text-[11px] bg-transparent text-muted-foreground border-none outline-none cursor-pointer hover:text-foreground min-w-0 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <option value="0">Off</option>
            <option value="0.1">10%</option>
            <option value="0.2">20%</option>
            <option value="0.3">30%</option>
            <option value="0.4">40%</option>
            <option value="0.5">50%</option>
            <option value="0.6">60%</option>
            <option value="0.7">70%</option>
            <option value="0.8">80%</option>
            <option value="0.9">90%</option>
          </select>
          <select
            value={thinkingLevel}
            onChange={(e) =>
              handleUpdateCard({ thinkingLevel: e.target.value as 'off' | 'low' | 'medium' | 'high' | 'adaptive' })
            }
            className="text-[11px] bg-transparent text-muted-foreground border-none outline-none cursor-pointer hover:text-foreground w-auto"
          >
            <option value="off">Off</option>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
            <option value="adaptive">Adaptive</option>
          </select>
          {isStreaming ? (
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto h-6 px-2 text-xs text-muted-foreground"
              onClick={handleStop}
              disabled={isStopping || nodeOffline}
            >
              <Square className="size-3 fill-current" />
              {isStopping ? 'Stopping...' : 'Stop'}
            </Button>
          ) : sessionId ? (
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto h-6 px-2 text-xs text-muted-foreground"
              onClick={() => handleSend('Continue')}
              disabled={nodeOffline}
            >
              <Play className="size-3 fill-current" />
              Continue
            </Button>
          ) : null}
        </div>
      )}

      {/* Subagent activity feed */}
      <SubagentFeed subagents={subagents} />

      <SessionNotification
        message={notification}
        onDismiss={() => {
          setSendError(null);
          setDismissedError(notification);
        }}
      />

      {/* Prompt input — pinned to bottom */}
      <PromptInput
        cardId={cardId}
        isRunning={isStreaming}
        hasSession={!!sessionId || sessionActive}
        isPending={isStarting || nodeOffline}
        onSend={handleSend}
        onStop={handleStop}
        onCompact={!!sessionId || sessionActive ? () => void handleSend('/compact') : undefined}
        onPromptSent={onPromptSent}
        busy={sendButtonBusy}
        contextPercent={contextPercent}
        compacted={compacted}
        textareaRef={textareaRef}
        prefill={promptPrefill}
        keepFocusAfterSend={keepFocusAfterSend}
      />
    </div>
  );
});


function StatusBadge({ status }: { status: string }) {
  let variant: 'default' | 'secondary' | 'destructive' | 'outline';
  let label: string;

  switch (status) {
    case 'running':
    case 'starting':
      variant = 'default';
      label = status === 'starting' ? 'Starting...' : 'Running';
      break;
    case 'completed':
    case 'stopped':
      variant = 'secondary';
      label = 'Completed';
      break;
    default:
      variant = 'destructive';
      label = 'Errored';
  }

  return (
    <Badge variant={variant} className="text-xs">
      {label}
    </Badge>
  );
}


function SessionNotification({ message, onDismiss }: { message: string | null; onDismiss: () => void }) {
  if (!message) return null;
  return (
    <div className="mx-3 my-1.5 flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive shrink-0">
      <AlertCircle className="mt-0.5 size-4 shrink-0" />
      <span className="flex-1 break-words">{message}</span>
      <button type="button" onClick={onDismiss} className="shrink-0 hover:opacity-70">
        <X className="size-4" />
      </button>
    </div>
  );
}


function PromptInput({
  cardId,
  isRunning,
  hasSession,
  isPending,
  onSend,
  onStop,
  onCompact,
  onPromptSent,
  busy,
  contextPercent,
  compacted,
  textareaRef,
  prefill,
  keepFocusAfterSend = false,
}: {
  cardId: number;
  isRunning: boolean;
  hasSession: boolean;
  isPending: boolean;
  onSend: (message: string, files?: FileRef[]) => boolean | Promise<boolean>;
  onStop: () => void;
  onCompact?: () => void;
  onPromptSent?: () => void;
  busy: boolean;
  contextPercent: number | null;
  compacted: boolean;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  prefill?: { text: string } | null;
  keepFocusAfterSend?: boolean;
}) {
  const storageKey = `prompt-draft-${cardId}`;
  const [text, setText] = useState(() => {
    try {
      return localStorage.getItem(storageKey) ?? '';
    } catch {
      return '';
    }
  });
  const [files, setFiles] = useState<File[]>([]);
  const [fileErrors, setFileErrors] = useState<string[]>([]);
  const localRef = useRef<HTMLTextAreaElement>(null);
  const ref = textareaRef ?? localRef;
  const textRef = useRef(text);

  function updateText(val: string) {
    textRef.current = val;
    setText(val);
    try {
      if (val) localStorage.setItem(storageKey, val);
      else localStorage.removeItem(storageKey);
    } catch {
      /* localStorage unavailable */
    }
  }

  useEffect(() => {
    if (!prefill) return;
    updateText(prefill.text);
    const ta = ref.current;
    if (!ta) return;
    requestAnimationFrame(() => {
      ta.focus();
      ta.selectionStart = ta.selectionEnd = prefill.text.length;
    });
  }, [prefill]);

  useEffect(() => {
    let stored = '';
    try {
      stored = localStorage.getItem(storageKey) ?? '';
    } catch {
      /* localStorage unavailable */
    }
    textRef.current = stored;
    setText(stored);
  }, [storageKey]);

  useEffect(() => {
    function handler(e: Event) {
      const { cardId: id, char } = (e as CustomEvent<TypeFocusDetail>).detail;
      if (id !== cardId) return;
      const ta = ref.current;
      if (!ta) return;
      ta.focus();
      const next = ta.value + char;
      updateText(next);
      requestAnimationFrame(() => {
        ta.selectionStart = ta.selectionEnd = next.length;
      });
    }
    window.addEventListener(TYPE_FOCUS_EVENT, handler);
    return () => window.removeEventListener(TYPE_FOCUS_EVENT, handler);
  });

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed && files.length === 0) return;

    setFileErrors([]);

    const draft = files.length === 0 ? text : '';
    if (draft) updateText('');

    let sent = false;
    if (files.length > 0) {
      try {
        const refs = await uploadFiles(files);
        sent = await onSend(trimmed || 'Please review the attached files.', refs);
      } catch {
        setFileErrors(['Failed to upload files']);
        return;
      }
    } else {
      sent = await onSend(trimmed);
    }
    if (!sent) {
      if (draft && !textRef.current) updateText(draft);
      return;
    }
    updateText('');
    setFiles([]);
    onPromptSent?.();
    if (parseAppCommands(trimmed).action === 'sleep') {
      window.dispatchEvent(new CustomEvent('orchestrel:card-slept', { detail: { cardId } }));
    }
    if (!keepFocusAfterSend) ref.current?.blur();
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Escape') {
      if (isRunning) {
        e.preventDefault();
        onStop();
      } else {
        ref.current?.blur();
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      }
      return;
    }
    if (e.key === 'c' && e.ctrlKey && !e.shiftKey && !e.metaKey) {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        e.preventDefault();
        updateText('');
        setFiles([]);
      }
      return;
    }
    if (e.key === 'w' && e.ctrlKey && !e.shiftKey && !e.metaKey) {
      e.preventDefault();
      const ta = ref.current;
      if (!ta) return;
      const pos = ta.selectionStart;
      const before = text.slice(0, pos);
      const m = before.match(/(\S+\s*)$/);
      const del = m ? m[1].length : 0;
      if (del > 0) {
        const next = text.slice(0, pos - del) + text.slice(pos);
        updateText(next);
        requestAnimationFrame(() => {
          ta.selectionStart = ta.selectionEnd = pos - del;
        });
      }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit(e);
    }
  }

  const { ws: wsClient } = useStore();
  const [wsConnected, setWsConnected] = useState(wsClient.connected);
  useEffect(() => {
    const id = setInterval(() => setWsConnected(wsClient.connected), 500);
    const onVis = () => setWsConnected(wsClient.connected);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [wsClient]);

  const disabled = isPending || busy || (!text.trim() && files.length === 0);

  return (
    <form onSubmit={handleSubmit} className="shrink-0 border-t border-border bg-muted px-3 py-2">
      <FileAttachments
        files={files}
        errors={fileErrors}
        disabled={!isRunning && !hasSession}
        onFilesChange={setFiles}
        onErrorsChange={setFileErrors}
      >
        {({ onPaste, openPicker, dragging }) => (
          <div className={`flex gap-2 ${dragging ? 'rounded-md ring-2 ring-neon-cyan/50' : ''}`}>
            <div className="relative min-w-0 flex-1">
              <Textarea
                ref={ref}
                value={text}
                onChange={(e) => updateText(e.target.value)}
                onKeyDown={handleKeyDown}
                onPaste={onPaste}
                onFocus={() => window.dispatchEvent(new CustomEvent('orchestrel:prompt-focus', { detail: { cardId } }))}
                onBlur={() => window.dispatchEvent(new CustomEvent('orchestrel:prompt-blur'))}
                placeholder={isRunning ? 'Send a follow-up message...' : 'Enter a prompt to start a session...'}
                rows={3}
                // oxlint-disable-next-line orchestrel/no-overflow-auto -- native textarea handles own scroll
                className="min-h-full max-h-40 resize-none overflow-y-auto pr-10 focus-ring"
              />
              {!wsConnected && (
                <button
                  type="button"
                  onClick={() => wsClient.forceReconnect()}
                  className="absolute right-2 top-2 flex items-center gap-1 rounded-md bg-destructive/15 px-2 py-1 text-xs font-medium text-destructive transition-colors hover:bg-destructive/25"
                  title="WebSocket disconnected — tap to reconnect"
                >
                  <WifiOff className="size-3" />
                  Reconnect
                </button>
              )}
              {(isRunning || hasSession) && (
                <div className="absolute bottom-2 right-2">
                  <FilePickerButton onClick={openPicker} />
                </div>
              )}
            </div>
            <div className="flex shrink-0 flex-col items-center justify-end gap-1.5">
              <ContextGauge percent={contextPercent} compacted={compacted} onCompact={onCompact} />
              <Button type="submit" disabled={disabled} className="size-[50px] p-0 sm:size-[34px]">
                {busy ? (
                  <Loader2 className="size-5 sm:size-4 animate-spin" />
                ) : (
                  <Send className="size-5 sm:size-4" />
                )}
              </Button>
            </div>
          </div>
        )}
      </FileAttachments>
    </form>
  );
}
