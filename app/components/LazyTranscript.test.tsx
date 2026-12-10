/** @vitest-environment jsdom */
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LazyTranscript } from './LazyTranscript';
import type { ConversationEntry } from '~/lib/message-accumulator';
import { TranscriptProjection } from '~/lib/transcript-projection';
import type { TranscriptHistoryPage } from '../../src/shared/transcript-history';

vi.mock('./MessageBlock', () => ({
  MessageBlock: ({ entry, index }: { entry: ConversationEntry; index: number }) => (
    <div data-testid="message-block" data-index={index}>
      {entry.kind === 'user' ? entry.content : entry.kind}
    </div>
  ),
}));

function conversation(count: number): ConversationEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    kind: 'user',
    content: `Message ${i}`,
  }));
}

function setViewportMetrics(
  viewport: HTMLElement,
  metrics: { scrollHeight: number; clientHeight: number; scrollTop: number },
) {
  Object.defineProperties(viewport, {
    scrollHeight: { configurable: true, value: metrics.scrollHeight },
    clientHeight: { configurable: true, value: metrics.clientHeight },
    scrollTop: { configurable: true, writable: true, value: metrics.scrollTop },
  });
}

function projectionWith(options: {
  windowChange?: TranscriptProjection['windowChange'];
  historyLoaded?: boolean;
  hasOlder?: boolean;
  hasNewer?: boolean;
} = {}): TranscriptProjection {
  const projection = new TranscriptProjection();
  projection.historyLoaded = options.historyLoaded ?? true;
  projection.windowChange = options.windowChange ?? 'replace';
  if (options.hasOlder || options.hasNewer) {
    const page: TranscriptHistoryPage = {
      sessionId: 'sess-1',
      revision: 'rev-1',
      records: [],
      before: null,
      after: null,
      prefix: '',
      hasOlder: options.hasOlder ?? false,
      hasNewer: options.hasNewer ?? false,
      reset: false,
    };
    projection.applyPage(page);
  }
  return projection;
}

describe('LazyTranscript auto-scroll', () => {
  let rafCallbacks: FrameRequestCallback[];
  let resizeObservers: ResizeObserverCallback[];

  beforeEach(() => {
    rafCallbacks = [];
    resizeObservers = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          resizeObservers.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      rafCallbacks.push(callback);
      return rafCallbacks.length;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafCallbacks[id - 1] = () => {};
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function flushAnimationFrames() {
    const callbacks = rafCallbacks;
    rafCallbacks = [];
    callbacks.forEach((callback) => callback(0));
  }

  function triggerResizeObservers() {
    resizeObservers.forEach((callback) => callback([] as ResizeObserverEntry[], {} as ResizeObserver));
  }

  it('does not scroll to bottom when a new entry arrives and the user has scrolled up', () => {
    const props = {
      cardId: 1,
      accentColor: null,
      projection: projectionWith({ windowChange: 'tail' }),
      showScrollButton: false,
      onShowScrollButtonChange: vi.fn(),
    };

    const { container, rerender } = render(<LazyTranscript {...props} conversation={conversation(3)} />);
    const viewport = container.querySelector('[data-slot="scroll-area-viewport"]') as HTMLElement;
    const scrollTo = vi.fn((options?: ScrollToOptions | number) => {
      if (typeof options === 'object') viewport.scrollTop = Number(options.top);
    });
    viewport.scrollTo = scrollTo as HTMLDivElement['scrollTo'];

    act(flushAnimationFrames);

    setViewportMetrics(viewport, { scrollHeight: 1000, clientHeight: 400, scrollTop: 100 });
    act(() => viewport.dispatchEvent(new Event('scroll')));
    scrollTo.mockClear();

    setViewportMetrics(viewport, { scrollHeight: 1250, clientHeight: 400, scrollTop: 100 });
    rerender(<LazyTranscript {...props} conversation={conversation(4)} />);
    act(flushAnimationFrames);

    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('scrolls to the bottom when entries append while the reader is near the bottom', () => {
    const props = {
      cardId: 1,
      accentColor: null,
      projection: projectionWith({ windowChange: 'tail' }),
      showScrollButton: false,
      onShowScrollButtonChange: vi.fn(),
    };

    const { container, rerender } = render(<LazyTranscript {...props} conversation={conversation(3)} />);
    const viewport = container.querySelector('[data-slot="scroll-area-viewport"]') as HTMLElement;
    const scrollTo = vi.fn((options?: ScrollToOptions | number) => {
      if (typeof options === 'object') viewport.scrollTop = Number(options.top);
    });
    viewport.scrollTo = scrollTo as HTMLDivElement['scrollTo'];
    setViewportMetrics(viewport, { scrollHeight: 1000, clientHeight: 400, scrollTop: 520 });
    act(() => viewport.dispatchEvent(new Event('scroll')));

    setViewportMetrics(viewport, { scrollHeight: 1250, clientHeight: 400, scrollTop: 520 });
    rerender(<LazyTranscript {...props} conversation={conversation(4)} />);
    act(flushAnimationFrames);

    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1250, behavior: 'auto' });
    expect(screen.getAllByTestId('message-block')).toHaveLength(4);
  });

  it('pins to bottom when the reader sends a prompt after scrolling up', () => {
    const props = {
      cardId: 1,
      accentColor: null,
      projection: projectionWith({ windowChange: 'tail' }),
      showScrollButton: false,
      onShowScrollButtonChange: vi.fn(),
    };

    const { container, rerender } = render(
      <LazyTranscript {...props} conversation={conversation(3)} scrollToBottomSeq={0} />,
    );
    const viewport = container.querySelector('[data-slot="scroll-area-viewport"]') as HTMLElement;
    const scrollTo = vi.fn((options?: ScrollToOptions | number) => {
      if (typeof options === 'object') viewport.scrollTop = Number(options.top);
    });
    viewport.scrollTo = scrollTo as HTMLDivElement['scrollTo'];
    act(flushAnimationFrames);

    setViewportMetrics(viewport, { scrollHeight: 1000, clientHeight: 400, scrollTop: 100 });
    act(() => viewport.dispatchEvent(new Event('scroll')));
    scrollTo.mockClear();

    setViewportMetrics(viewport, { scrollHeight: 1250, clientHeight: 400, scrollTop: 100 });
    rerender(<LazyTranscript {...props} conversation={conversation(4)} scrollToBottomSeq={1} />);
    act(flushAnimationFrames);

    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1250, behavior: 'auto' });
  });

  it('keeps transcript pinned to bottom while initial history content finishes sizing', () => {
    const props = {
      cardId: 1,
      accentColor: null,
      projection: projectionWith({ windowChange: 'tail' }),
      showScrollButton: false,
      onShowScrollButtonChange: vi.fn(),
    };

    const { container } = render(<LazyTranscript {...props} conversation={conversation(3)} />);
    const viewport = container.querySelector('[data-slot="scroll-area-viewport"]') as HTMLElement;
    const scrollTo = vi.fn((options?: ScrollToOptions | number) => {
      if (typeof options === 'object') viewport.scrollTop = Number(options.top);
    });
    viewport.scrollTo = scrollTo as HTMLDivElement['scrollTo'];

    setViewportMetrics(viewport, { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 });
    act(flushAnimationFrames);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1000, behavior: 'auto' });

    scrollTo.mockClear();
    setViewportMetrics(viewport, { scrollHeight: 1400, clientHeight: 400, scrollTop: 600 });
    act(triggerResizeObservers);
    act(flushAnimationFrames);

    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1400, behavior: 'auto' });
  });

  it('stays pinned when fast-growing content widens the gap past the threshold without user scrolling', () => {
    const props = {
      cardId: 1,
      accentColor: null,
      projection: projectionWith({ windowChange: 'tail' }),
      showScrollButton: false,
      onShowScrollButtonChange: vi.fn(),
    };

    const { container, rerender } = render(<LazyTranscript {...props} conversation={conversation(3)} />);
    const viewport = container.querySelector('[data-slot="scroll-area-viewport"]') as HTMLElement;
    const scrollTo = vi.fn((options?: ScrollToOptions | number) => {
      if (typeof options === 'object') viewport.scrollTop = Number(options.top);
    });
    viewport.scrollTo = scrollTo as HTMLDivElement['scrollTo'];

    setViewportMetrics(viewport, { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });
    act(() => viewport.dispatchEvent(new Event('scroll')));

    setViewportMetrics(viewport, { scrollHeight: 1500, clientHeight: 400, scrollTop: 600 });
    act(() => viewport.dispatchEvent(new Event('scroll')));
    scrollTo.mockClear();

    setViewportMetrics(viewport, { scrollHeight: 1600, clientHeight: 400, scrollTop: 600 });
    rerender(<LazyTranscript {...props} conversation={conversation(4)} />);
    act(flushAnimationFrames);

    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1600, behavior: 'auto' });
  });

  it('pins to bottom for late content growth well after the initial lock, with no streaming', () => {
    const props = {
      cardId: 1,
      accentColor: null,
      projection: projectionWith({ windowChange: 'tail' }),
      showScrollButton: false,
      onShowScrollButtonChange: vi.fn(),
    };

    const { container, rerender } = render(<LazyTranscript {...props} conversation={conversation(3)} />);
    const viewport = container.querySelector('[data-slot="scroll-area-viewport"]') as HTMLElement;
    const scrollTo = vi.fn((options?: ScrollToOptions | number) => {
      if (typeof options === 'object') viewport.scrollTop = Number(options.top);
    });
    viewport.scrollTo = scrollTo as HTMLDivElement['scrollTo'];

    setViewportMetrics(viewport, { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });
    act(() => viewport.dispatchEvent(new Event('scroll')));
    act(flushAnimationFrames);
    scrollTo.mockClear();

    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + 600);

    setViewportMetrics(viewport, { scrollHeight: 1500, clientHeight: 400, scrollTop: 600 });
    rerender(<LazyTranscript {...props} conversation={conversation(4)} />);
    act(triggerResizeObservers);
    act(flushAnimationFrames);

    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1500, behavior: 'auto' });
    vi.restoreAllMocks();
  });

  it('does not pull the reader down when older history prepends at the top', () => {
    const props = {
      cardId: 1,
      accentColor: null,
      projection: projectionWith({ windowChange: 'tail' }),
      showScrollButton: false,
      onShowScrollButtonChange: vi.fn(),
    };

    const { container, rerender } = render(<LazyTranscript {...props} conversation={conversation(3)} />);
    const viewport = container.querySelector('[data-slot="scroll-area-viewport"]') as HTMLElement;
    const scrollTo = vi.fn((options?: ScrollToOptions | number) => {
      if (typeof options === 'object') viewport.scrollTop = Number(options.top);
    });
    viewport.scrollTo = scrollTo as HTMLDivElement['scrollTo'];

    setViewportMetrics(viewport, { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });
    act(() => viewport.dispatchEvent(new Event('scroll')));
    act(flushAnimationFrames);
    scrollTo.mockClear();

    setViewportMetrics(viewport, { scrollHeight: 1250, clientHeight: 400, scrollTop: 600 });
    rerender(
      <LazyTranscript
        {...props}
        projection={projectionWith({ windowChange: 'head' })}
        conversation={[{ kind: 'user', content: 'Older message' }, ...conversation(3)]}
      />,
    );
    act(flushAnimationFrames);

    expect(scrollTo).not.toHaveBeenCalled();
  });
});

describe('LazyTranscript infinite scroll', () => {
  class FakeIntersectionObserver {
    static instances: FakeIntersectionObserver[] = [];
    callback: IntersectionObserverCallback;
    constructor(callback: IntersectionObserverCallback) {
      this.callback = callback;
      FakeIntersectionObserver.instances.push(this);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
    trigger(el: Element, isIntersecting: boolean) {
      this.callback(
        [{ target: el, isIntersecting } as IntersectionObserverEntry],
        this as unknown as IntersectionObserver,
      );
    }
  }

  let rafCallbacks: FrameRequestCallback[];

  beforeEach(() => {
    rafCallbacks = [];
    FakeIntersectionObserver.instances = [];
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      rafCallbacks.push(callback);
      return rafCallbacks.length;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafCallbacks[id - 1] = () => {};
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders only the newest rows and re-windows when the transcript is replaced', () => {
    const props = {
      cardId: 1,
      accentColor: null,
      projection: projectionWith(),
      showScrollButton: false,
      onShowScrollButtonChange: vi.fn(),
    };

    const { container, rerender } = render(<LazyTranscript {...props} conversation={conversation(200)} />);
    expect(container.querySelectorAll('[data-message-row]')).toHaveLength(120);

    rerender(<LazyTranscript {...props} projection={projectionWith()} conversation={conversation(5)} />);
    expect(container.querySelectorAll('[data-message-row]')).toHaveLength(5);
  });

  it('pages older history only after the reader scrolls up', () => {
    const onLoadOlderHistory = vi.fn().mockResolvedValue(undefined);
    const { container } = render(
      <LazyTranscript
        cardId={1}
        conversation={conversation(3)}
        accentColor={null}
        projection={projectionWith({ hasOlder: true })}
        showScrollButton={false}
        onLoadOlderHistory={onLoadOlderHistory}
        onShowScrollButtonChange={vi.fn()}
      />,
    );
    const viewport = container.querySelector('[data-slot="scroll-area-viewport"]') as HTMLElement;
    viewport.scrollTo = vi.fn() as HTMLDivElement['scrollTo'];
    act(() => rafCallbacks.splice(0).forEach((callback) => callback(0)));
    const top = container.querySelector('[data-testid="transcript-top-sentinel"]') as Element;
    const observer = FakeIntersectionObserver.instances.at(-1)!;

    setViewportMetrics(viewport, { scrollHeight: 1000, clientHeight: 400, scrollTop: 0 });
    act(() => observer.trigger(top, true));
    expect(onLoadOlderHistory).not.toHaveBeenCalled();

    setViewportMetrics(viewport, { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });
    act(() => viewport.dispatchEvent(new Event('scroll')));
    setViewportMetrics(viewport, { scrollHeight: 1000, clientHeight: 400, scrollTop: 100 });
    act(() => viewport.dispatchEvent(new Event('scroll')));
    act(() => observer.trigger(top, true));
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);
  });
});
