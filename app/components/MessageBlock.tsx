import { memo, useState, useMemo, useCallback, useLayoutEffect, useRef } from 'react';
import { observer } from 'mobx-react-lite';
import { Check, ChevronDown, ChevronRight, Copy, Pencil } from 'lucide-react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ToolUseBlock } from './ToolUseBlock';
import { MessageAudioButton } from './MessageAudioButton';
import { BashToolBlock } from './BashToolBlock';
import { ExpandableBlock } from './ExpandableBlock';
import { Collapsible, CollapsibleTrigger } from '~/components/ui/collapsible';
import { ScrollArea, ScrollBar } from '~/components/ui/scroll-area';
import type { ConversationEntry, ContentBlock, TurnResult } from '~/lib/message-accumulator';
import { copyText } from '~/lib/utils';
import { formatEntryTime } from '~/lib/entry-time';

const URL_RE = /https?:\/\/[^\s<>"')\]]+/g;

const MODEL_PRICING: Record<string, { input: number; output: number; cacheWrite: number; cacheRead: number }> = {
  'claude-sonnet-4-6': { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  'claude-opus-4-6': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 },
  'claude-haiku-3-5': { input: 0.8, output: 4, cacheWrite: 1, cacheRead: 0.08 },
  'claude-sonnet-4-5': { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  'claude-sonnet-3-7': { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  'claude-sonnet-3-5': { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
};

function lookupPricing(model: string) {
  if (MODEL_PRICING[model]) return MODEL_PRICING[model];
  for (const key of Object.keys(MODEL_PRICING)) {
    if (model.startsWith(key)) return MODEL_PRICING[key];
  }
  return null;
}

type ModelUsageEntry = {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
};

function calcCostFromModelUsage(
  modelUsage: Record<string, ModelUsageEntry>,
  fallback: number | undefined,
): number | undefined {
  let total = 0;
  let allKnown = true;
  for (const [model, usage] of Object.entries(modelUsage)) {
    const p = lookupPricing(model);
    if (!p) {
      allKnown = false;
      total += usage.costUsd;
      continue;
    }
    total += (usage.inputTokens * p.input + usage.outputTokens * p.output) / 1_000_000;
  }
  if (!allKnown && fallback != null) return fallback;
  return Object.keys(modelUsage).length ? total : fallback;
}

function linkifyChildren(children: React.ReactNode, color: string): React.ReactNode {
  if (typeof children === 'string') {
    const parts: React.ReactNode[] = [];
    let last = 0;
    for (const m of children.matchAll(URL_RE)) {
      const idx = m.index!;
      if (idx > last) parts.push(children.slice(last, idx));
      const url = m[0];
      parts.push(
        <a
          key={idx}
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="underline hover:opacity-80"
          style={{ color }}
        >
          {url}
        </a>,
      );
      last = idx + url.length;
    }
    if (parts.length === 0) return children;
    if (last < children.length) parts.push(children.slice(last));
    return parts;
  }
  return children;
}

function nodeText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const n = node as { type?: string; value?: string; children?: unknown[] };
  if (n.type === 'text' && typeof n.value === 'string') return n.value;
  if (Array.isArray(n.children)) return n.children.map(nodeText).join('');
  return '';
}

function mdComponents(linkColor: string): Components {
  return {
    a: ({ href, children }) => (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="underline hover:opacity-80"
        style={{ color: linkColor }}
      >
        {children}
      </a>
    ),
    code: ({ children, ...rest }) => (
      <code className="bg-elevated rounded px-1 py-0.5 text-xs" {...rest}>
        {linkifyChildren(children, linkColor)}
      </code>
    ),
    pre: ({ node }) => (
      <ScrollArea className="bg-elevated rounded text-xs my-2 max-w-full">
        <pre className="px-3 py-2 whitespace-pre">
          <code>{linkifyChildren(nodeText(node), linkColor)}</code>
        </pre>
        <ScrollBar orientation="horizontal" />
      </ScrollArea>
    ),
    ul: ({ children }) => <ul className="list-disc pl-5 space-y-0.5">{children}</ul>,
    ol: ({ children }) => <ol className="list-decimal pl-5 space-y-0.5">{children}</ol>,
    li: ({ children }) => <li className="text-sm">{children}</li>,
    h1: ({ children }) => <h1 className="text-base font-bold mt-3 mb-1">{children}</h1>,
    h2: ({ children }) => <h2 className="text-sm font-bold mt-2 mb-1">{children}</h2>,
    h3: ({ children }) => <h3 className="text-sm font-semibold mt-2 mb-0.5">{children}</h3>,
    p: ({ children }) => <p className="text-sm my-1">{children}</p>,
    blockquote: ({ children }) => (
      <blockquote className="border-l-2 border-border pl-3 text-muted-foreground italic my-1">{children}</blockquote>
    ),
    table: ({ children }) => (
      <ScrollArea className="my-2">
        <table className="text-xs border-collapse">{children}</table>
        <ScrollBar orientation="horizontal" />
      </ScrollArea>
    ),
    th: ({ children }) => <th className="border border-border px-2 py-1 text-left font-semibold">{children}</th>,
    td: ({ children }) => <td className="border border-border px-2 py-1">{children}</td>,
    hr: () => <hr className="border-border my-2" />,
    strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
  };
}

function Markdown({ text, linkColor }: { text: string; linkColor: string }) {
  const components = useMemo(() => mdComponents(linkColor), [linkColor]);
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
      {text}
    </ReactMarkdown>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(() => {
    void copyText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }, [text]);

  return (
    <button
      onClick={handleCopy}
      className="self-start shrink-0 p-1 rounded -translate-x-0.5 text-muted-foreground hover:text-foreground"
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </button>
  );
}

function CopyableRow({
  children,
  copyText,
  actions,
}: {
  children: React.ReactNode;
  copyText: string;
  actions: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-0.5 min-w-0 max-w-full overflow-hidden">
      <div className="min-w-0">{children}</div>
      <div className="flex items-start justify-end gap-0.5 shrink-0 self-end">
        {actions}
        <CopyButton text={copyText} />
      </div>
    </div>
  );
}

const ThinkingBlock = observer(function ThinkingBlock({ block }: { block: ContentBlock }) {
  return (
    <ExpandableBlock
      block={block}
      className="rounded border border-border overflow-hidden my-1 min-w-0 max-w-full"
      triggerClassName="w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs font-medium bg-muted hover:bg-hover transition-colors min-w-0"
      header={<span className="text-muted-foreground">Thinking...</span>}
    >
      <div className="p-2 text-xs text-muted-foreground whitespace-pre-wrap break-words min-w-0">{block.content}</div>
    </ExpandableBlock>
  );
});

type Props = {
  entry: ConversationEntry;
  index: number;
  accentColor?: string | null;
  onEdit?: () => void;
};

export const MessageBlock = memo(
  observer(function MessageBlock({ entry, index: _index, accentColor, onEdit }: Props) {
    switch (entry.kind) {
      case 'blocks':
        return <BlocksEntry blocks={entry.blocks} accentColor={accentColor} />;
      case 'result':
        return <TurnEndBlock data={entry.data} timestamp={entry.timestamp} />;
      case 'turn_started': {
        const time = formatEntryTime(entry.timestamp);
        return (
          <div className="flex items-center gap-2 mt-3 mb-1 text-[11px] text-muted-foreground min-w-0 overflow-hidden">
            <div className="flex-1 border-t border-border shrink min-w-2" />
            <span className="shrink-0 whitespace-nowrap">
              Turn started
              {time ? ` · ${time}` : ''}
            </span>
            <div className="flex-1 border-t border-border shrink min-w-2" />
          </div>
        );
      }
      case 'user':
        return <UserBlock content={entry.content} accentColor={accentColor} onEdit={onEdit} />;
      case 'error':
        return <div className="text-xs text-destructive py-1 min-w-0 overflow-hidden">Error: {entry.message}</div>;
      case 'compact': {
        const time = formatEntryTime(entry.timestamp);
        return (
          <div className="flex items-center gap-2 my-2 text-[11px] text-muted-foreground min-w-0 overflow-hidden">
            <div className="flex-1 border-t border-neon-amber/30 shrink min-w-2" />
            <span className="text-neon-amber shrink-0">
              {entry.label ?? 'Context compacted'}
              {time ? ` · ${time}` : ''}
            </span>
            <div className="flex-1 border-t border-neon-amber/30 shrink min-w-2" />
          </div>
        );
      }
      case 'system':
        return entry.subtype === 'init' ? (
          <div className="flex flex-col items-center gap-1 my-2 text-[11px] text-muted-foreground min-w-0 overflow-hidden">
            <div className="flex items-center gap-2 w-full min-w-0">
              <div className="flex-1 border-t border-border shrink min-w-2" />
              <span className="shrink-0">
                Session started · {entry.model ?? 'unknown'}
                {formatEntryTime(entry.timestamp) ? ` · ${formatEntryTime(entry.timestamp)}` : ''}
              </span>
              <div className="flex-1 border-t border-border shrink min-w-2" />
            </div>
          </div>
        ) : (
          <div className="text-xs text-muted-foreground py-1 min-w-0 overflow-hidden">{entry.subtype}</div>
        );
      default:
        return null;
    }
  }),
);

function BlocksEntry({ blocks, accentColor }: { blocks: ContentBlock[]; accentColor?: string | null }) {
  return (
    <>
      {blocks.map((block, i) => {
        if (block.type === 'text') {
          return <TextBlock key={i} content={block.content} accentColor={accentColor} complete={block.complete} />;
        }
        if (block.type === 'thinking') {
          return (
            <div key={i} className="py-1 min-w-0 overflow-hidden">
              <ThinkingBlock block={block} />
            </div>
          );
        }
        if (block.type === 'tool_use') {
          let input: Record<string, unknown> = {};
          if (block.input) {
            try {
              input = JSON.parse(block.input) as Record<string, unknown>;
            } catch {
              input = {};
            }
          }
          const name = block.name ?? '';
          if (name === 'Bash' || name === 'bash') {
            return (
              <div key={i} className="py-1 min-w-0 overflow-hidden">
                <BashToolBlock block={block} input={input} isRunning={!block.complete && !block.output} />
              </div>
            );
          }
          return (
            <div key={i} className="py-1 min-w-0 overflow-hidden">
              <ToolUseBlock block={block} input={input} />
            </div>
          );
        }
        return null;
      })}
    </>
  );
}

function TextBlock({
  content,
  accentColor,
  complete,
}: {
  content: string;
  accentColor?: string | null;
  complete: boolean;
}) {
  const linkColor = accentColor || 'var(--neon-cyan)';
  return (
    <div className="group py-2 min-w-0 max-w-full overflow-hidden">
      <CopyableRow copyText={content} actions={complete ? <MessageAudioButton text={content} /> : null}>
        <div className="text-sm text-foreground min-w-0 break-words">
          <Markdown text={content} linkColor={linkColor} />
        </div>
      </CopyableRow>
    </div>
  );
}

function TurnEndBlock({ data, timestamp }: { data: TurnResult; timestamp?: number }) {
  const isSuccess = data.subtype === 'success' || data.subtype === 'error_max_turns';
  const cost = data.modelUsage ? calcCostFromModelUsage(data.modelUsage, data.costUsd) : data.costUsd;
  const durationSec = data.durationMs != null ? (data.durationMs / 1000).toFixed(1) : null;
  const time = formatEntryTime(timestamp);

  if (!isSuccess) {
    const detail = data.errorMessage?.trim() || data.subtype || 'unknown error';
    return (
      <div className="my-2 min-w-0 overflow-hidden">
        <div className="rounded border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive min-w-0">
          <div className="font-semibold">Turn failed{time ? ` · ${time}` : ''}</div>
          <div className="mt-1 whitespace-pre-wrap break-all overflow-hidden text-destructive/90">{detail}</div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center gap-1 my-2 text-[11px] text-muted-foreground min-w-0 overflow-hidden">
      <div className="flex items-center gap-2 w-full min-w-0">
        <div className="flex-1 border-t border-border shrink min-w-2" />
        <span className="shrink-0">
          Turn complete
          {time ? ` · ${time}` : ''}
          {cost != null && ` · $${cost.toFixed(4)}`}
          {durationSec != null && ` · ${durationSec}s`}
        </span>
        <div className="flex-1 border-t border-border shrink min-w-2" />
      </div>
    </div>
  );
}

function UserBlock({
  content,
  accentColor,
  onEdit,
}: {
  content: string;
  accentColor?: string | null;
  onEdit?: () => void;
}) {
  if (!content) return null;

  const fileMatch = content.match(
    /^I've attached the following files for you to review\. Use the Read tool to read them:\n((?:- .+\n)+)\n([\s\S]*)$/,
  );
  let attachedFiles: { name: string; mimeType: string }[] = [];
  let displayText = content;

  if (fileMatch) {
    const fileLines = fileMatch[1].trim().split('\n');
    attachedFiles = fileLines.map((line) => {
      const m = line.match(/^- .+\((.+?), (.+?)\)$/);
      return m ? { name: m[1], mimeType: m[2] } : { name: line, mimeType: '' };
    });
    displayText = fileMatch[2] || '';
  }

  const accentVar = accentColor || 'var(--neon-cyan)';
  const needsMeasurement = displayText.length <= 100 && !displayText.includes('\n');
  const firstLine = displayText.split(/\r?\n/, 1)[0];
  const [collapsible, setCollapsible] = useState(!needsMeasurement);
  const [expanded, setExpanded] = useState(false);
  const measureRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    if (!needsMeasurement) {
      setCollapsible(true);
      return;
    }
    const el = measureRef.current;
    if (!el) return;
    const update = () => {
      const lineHeight = Number.parseFloat(getComputedStyle(el).lineHeight) || 20;
      const height = el.scrollHeight;
      if (height === 0) return;
      setCollapsible(height > lineHeight * 1.5);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [displayText, needsMeasurement]);

  return (
    <div className="flex justify-end my-2 min-w-0">
      <Collapsible
        open={!collapsible || expanded}
        onOpenChange={setExpanded}
        className="group text-sm text-foreground bg-card rounded-lg pl-3 pr-1 py-2 max-w-[85%] border-l-2 min-w-0 overflow-hidden"
        style={{ borderLeftColor: accentVar }}
      >
        {attachedFiles.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mb-2">
            {attachedFiles.map((f, i) => (
              <span
                key={i}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-muted text-xs text-muted-foreground border border-border"
              >
                {f.name}
              </span>
            ))}
          </div>
        )}
        <div className="flex items-start gap-1.5 min-w-0 max-w-full overflow-hidden">
          <div className="relative flex-1 min-w-0">
            {needsMeasurement && (
              <span
                ref={measureRef}
                aria-hidden="true"
                className="pointer-events-none invisible absolute inset-x-0 top-0 whitespace-pre-wrap break-words"
              >
                {displayText}
              </span>
            )}
            {collapsible ? (
              <CollapsibleTrigger className="flex w-full items-start gap-1.5 text-left min-w-0">
                <span className="flex h-5 items-center shrink-0">
                  {expanded ? (
                    <ChevronDown className="size-3.5 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="size-3.5 text-muted-foreground" />
                  )}
                </span>
                {expanded ? (
                  <span className="whitespace-pre-wrap break-words min-w-0">{displayText}</span>
                ) : (
                  <span className="truncate min-w-0">{firstLine}</span>
                )}
              </CollapsibleTrigger>
            ) : (
              <div className="whitespace-pre-wrap break-words min-w-0">{displayText}</div>
            )}
          </div>
          {onEdit && (
            <button
              type="button"
              onClick={onEdit}
              title="Edit message"
              aria-label="Edit message"
              className="self-start shrink-0 p-1 rounded text-muted-foreground hover:text-foreground"
            >
              <Pencil className="size-3.5" />
            </button>
          )}
          <CopyButton text={displayText || content} />
        </div>
      </Collapsible>
    </div>
  );
}
