import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { MessageBlock } from './MessageBlock';
import { ScrollArea } from '~/components/ui/scroll-area';
import type { ConversationEntry } from '~/lib/message-accumulator';
import type { TranscriptProjection } from '~/lib/transcript-projection';

type Props = {
  cardId: number;
  projection?: TranscriptProjection;
  onLoadNewerHistory?: () => Promise<void>;
  onLoadOlderHistory?: () => Promise<void>;
  conversation: ConversationEntry[];
  accentColor?: string | null;
  showScrollButton: boolean;
  onShowScrollButtonChange: (show: boolean) => void;
  scrollToBottomSeq?: number;
  topRow?: ReactNode;
  editableUserIndex?: number;
  onEditLastUser?: () => void;
};

const INITIAL_ROWS = 120;
const ROW_BATCH = 80;
const TOP_LOAD_PX = 240;
const BOTTOM_GAP_PX = 120;
const SCROLL_BUTTON_GAP_PX = 60;

export function LazyTranscript({
  cardId,
  projection,
  onLoadNewerHistory,
  onLoadOlderHistory,
  conversation,
  accentColor,
  showScrollButton,
  onShowScrollButtonChange,
  scrollToBottomSeq,
  topRow,
  editableUserIndex = -1,
  onEditLastUser,
}: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  const frameRef = useRef<number | null>(null);
  const prevItemsLenRef = useRef(0);
  const scrollMetricsRef = useRef<{ scrollHeight: number; scrollTop: number; clientHeight: number } | null>(null);
  const prependAnchor = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const hasOlderRef = useRef(false);
  const itemsLenRef = useRef(0);
  const prevHistoryLoadedRef = useRef(false);
  const initialBottomLockUntilRef = useRef(0);
  const topSentinelRef = useRef<HTMLDivElement>(null);
  const bottomSentinelRef = useRef<HTMLDivElement>(null);
  const topVisibleRef = useRef(false);
  const bottomVisibleRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const loadingNewerRef = useRef(false);
  const userScrolledRef = useRef(false);
  const windowChanged = projection?.windowChange ?? 'replace';
  const historyLoaded = projection?.historyLoaded ?? false;
  const canPageOlder = projection?.hasOlderHistory ?? false;
  const canPageNewer = projection?.hasNewerHistory ?? false;
  const [renderedRows, setRenderedRows] = useState(INITIAL_ROWS);
  const renderedRowsRef = useRef(renderedRows);
  renderedRowsRef.current = renderedRows;
  const canPageOlderRef = useRef(canPageOlder);
  canPageOlderRef.current = canPageOlder;
  const canPageNewerRef = useRef(canPageNewer);
  canPageNewerRef.current = canPageNewer;
  const onLoadOlderHistoryRef = useRef(onLoadOlderHistory);
  onLoadOlderHistoryRef.current = onLoadOlderHistory;
  const onLoadNewerHistoryRef = useRef(onLoadNewerHistory);
  onLoadNewerHistoryRef.current = onLoadNewerHistory;

  const startIndex = Math.max(0, conversation.length - renderedRows);
  const visibleItems = conversation.slice(startIndex);

  const segments = useMemo(() => {
    const segs: { index: number; entry: ConversationEntry }[][] = [];
    let current: { index: number; entry: ConversationEntry }[] | null = null;
    visibleItems.forEach((entry, i) => {
      if (entry.kind === 'user' || !current) {
        current = [];
        segs.push(current);
      }
      current.push({ index: startIndex + i, entry });
    });
    return segs;
  }, [visibleItems, startIndex]);
  const hasOlder = startIndex > 0 || canPageOlder;
  hasOlderRef.current = hasOlder;
  itemsLenRef.current = conversation.length;

  const cancelScheduledScroll = useCallback(() => {
    if (frameRef.current == null) return;
    cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
  }, []);

  const scheduleScrollToBottom = useCallback(
    (behavior: ScrollBehavior = 'auto') => {
      cancelScheduledScroll();
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;
        const el = scrollRef.current;
        if (!el) return;
        el.scrollTo({ top: el.scrollHeight, behavior });
      });
    },
    [cancelScheduledScroll],
  );

  const loadOlder = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (!hasOlderRef.current || loadingOlderRef.current) return;
    const overflowing = el.scrollHeight > el.clientHeight + 1;
    if (overflowing && !userScrolledRef.current) return;
    const anchor = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
    if (renderedRowsRef.current >= itemsLenRef.current && canPageOlderRef.current && onLoadOlderHistoryRef.current) {
      const before = itemsLenRef.current;
      loadingOlderRef.current = true;
      prependAnchor.current = anchor;
      void Promise.resolve(onLoadOlderHistoryRef.current()).finally(() => {
        loadingOlderRef.current = false;
        if (itemsLenRef.current === before) prependAnchor.current = null;
      });
      return;
    }
    prependAnchor.current = anchor;
    setRenderedRows((count) => Math.min(itemsLenRef.current, count + ROW_BATCH));
  }, []);

  const loadNewer = useCallback(() => {
    if (!canPageNewerRef.current || loadingNewerRef.current || !onLoadNewerHistoryRef.current) return;
    loadingNewerRef.current = true;
    void Promise.resolve(onLoadNewerHistoryRef.current()).finally(() => {
      loadingNewerRef.current = false;
    });
  }, []);

  const updateScrollState = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;

    const metrics = {
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
    };

    const gap = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
    let nearBottom = gap < BOTTOM_GAP_PX;
    const prev = scrollMetricsRef.current;
    if (!nearBottom && nearBottomRef.current && prev) {
      const heightGrew = metrics.scrollHeight > prev.scrollHeight;
      const scrolledUp = metrics.scrollTop < prev.scrollTop;
      if (heightGrew && !scrolledUp) nearBottom = true;
    }
    if (prev && metrics.scrollTop < prev.scrollTop) userScrolledRef.current = true;
    scrollMetricsRef.current = metrics;
    nearBottomRef.current = nearBottom;
    onShowScrollButtonChange(gap >= SCROLL_BUTTON_GAP_PX);
  }, [onShowScrollButtonChange]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    updateScrollState();
    el.addEventListener('scroll', updateScrollState, { passive: true });
    return () => el.removeEventListener('scroll', updateScrollState);
  }, [cardId, updateScrollState]);

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const root = scrollRef.current;
    const top = topSentinelRef.current;
    const bottom = bottomSentinelRef.current;
    if (!root || !top || !bottom) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.target === top) {
            topVisibleRef.current = entry.isIntersecting;
            if (entry.isIntersecting) loadOlder();
          } else if (entry.target === bottom) {
            bottomVisibleRef.current = entry.isIntersecting;
            if (entry.isIntersecting) loadNewer();
          }
        }
      },
      { root, rootMargin: `${TOP_LOAD_PX}px 0px ${TOP_LOAD_PX}px 0px` },
    );
    observer.observe(top);
    observer.observe(bottom);
    return () => observer.disconnect();
  }, [loadOlder, loadNewer]);

  useEffect(() => {
    if (topVisibleRef.current) loadOlder();
    if (bottomVisibleRef.current) loadNewer();
  }, [conversation.length, renderedRows, canPageOlder, canPageNewer, loadOlder, loadNewer]);

  useEffect(() => {
    setRenderedRows(INITIAL_ROWS);
    nearBottomRef.current = true;
    userScrolledRef.current = false;
    prevItemsLenRef.current = itemsLenRef.current;
    scrollMetricsRef.current = null;
    prependAnchor.current = null;
    prevHistoryLoadedRef.current = false;
    initialBottomLockUntilRef.current = Date.now() + 500;
    scheduleScrollToBottom();
  }, [cardId, scheduleScrollToBottom]);

  useEffect(() => {
    const wasLoaded = prevHistoryLoadedRef.current;
    prevHistoryLoadedRef.current = historyLoaded;
    if (wasLoaded || !historyLoaded || conversation.length === 0) return;
    setRenderedRows(INITIAL_ROWS);
    nearBottomRef.current = true;
    prevItemsLenRef.current = conversation.length;
    scrollMetricsRef.current = null;
    prependAnchor.current = null;
    initialBottomLockUntilRef.current = Date.now() + 500;
    scheduleScrollToBottom();
  }, [historyLoaded, conversation.length, scheduleScrollToBottom]);

  useEffect(() => {
    const anchor = prependAnchor.current;
    if (!anchor) return;
    const el = scrollRef.current;
    if (!el) return;
    prependAnchor.current = null;
    requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight - anchor.scrollHeight + anchor.scrollTop;
      updateScrollState();
    });
  }, [renderedRows, updateScrollState]);

  useEffect(() => {
    const previousLen = prevItemsLenRef.current;
    const nextLen = conversation.length;
    prevItemsLenRef.current = nextLen;
    if (windowChanged === 'replace') setRenderedRows(INITIAL_ROWS);
    if (nextLen <= previousLen) return;

    setRenderedRows((count) => Math.min(nextLen, count + nextLen - previousLen));
    if (windowChanged !== 'head' && nearBottomRef.current) scheduleScrollToBottom();
  }, [conversation.length, windowChanged, scheduleScrollToBottom]);

  const prevScrollSeqRef = useRef(scrollToBottomSeq ?? 0);
  useEffect(() => {
    const seq = scrollToBottomSeq ?? 0;
    if (seq === prevScrollSeqRef.current) return;
    prevScrollSeqRef.current = seq;
    nearBottomRef.current = true;
    scheduleScrollToBottom();
  }, [scrollToBottomSeq, scheduleScrollToBottom]);

  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      if (conversation.length === 0) return;
      if (Date.now() < initialBottomLockUntilRef.current) {
        scheduleScrollToBottom();
        return;
      }
      if (!nearBottomRef.current) return;
      scheduleScrollToBottom();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [conversation.length, scheduleScrollToBottom]);

  useEffect(() => () => cancelScheduledScroll(), [cancelScheduledScroll]);

  return (
    <div className="relative flex-1 min-h-0 min-w-0">
      <ScrollArea
        viewportRef={scrollRef}
        viewportClassName="overflow-x-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        className="h-full"
      >
        <div ref={contentRef} className="px-3 py-2 space-y-1 min-w-0 max-w-full">
          <div ref={topSentinelRef} className="h-px" data-testid="transcript-top-sentinel" aria-hidden="true" />
          {topRow}
          {segments.map((rows) => (
            <div key={rows[0].index} className="space-y-1">
              {rows.map(({ index, entry }, j) => (
                <div
                  key={index}
                  data-message-row
                  className={j === 0 && entry.kind === 'user' ? 'sticky top-0 z-10 bg-card/95 py-1' : undefined}
                >
                  <MessageBlock
                    entry={entry}
                    index={index}
                    accentColor={accentColor}
                    onEdit={index === editableUserIndex ? onEditLastUser : undefined}
                  />
                </div>
              ))}
            </div>
          ))}
          <div ref={bottomSentinelRef} className="h-px" data-testid="transcript-bottom-sentinel" aria-hidden="true" />
        </div>
      </ScrollArea>

      {!historyLoaded && conversation.length === 0 && (
        <div className="absolute inset-0 flex items-center justify-center">
          <svg className="size-6 animate-spin text-muted-foreground" viewBox="0 0 24 24" fill="none">
            <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2" opacity="0.25" />
            <path d="M12 2a10 10 0 0 1 10 10" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
        </div>
      )}

      {showScrollButton && (
        <button
          type="button"
          onClick={() => scheduleScrollToBottom('smooth')}
          className="absolute bottom-3 right-3 size-8 flex items-center justify-center rounded-full bg-muted/80 border border-border text-muted-foreground shadow-md backdrop-blur-sm hover:bg-muted hover:text-foreground transition-colors"
        >
          <ChevronDown className="size-4" />
        </button>
      )}
    </div>
  );
}
