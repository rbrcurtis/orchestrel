import { useRef, useEffect } from 'react';
import { observer } from 'mobx-react-lite';
import { ScrollArea } from '~/components/ui/scroll-area';
import type { ContentBlock } from '~/lib/message-accumulator';
import { ExpandableBlock } from './ExpandableBlock';

/** Strip ANSI escape codes (colors, cursor moves, etc.) */
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]|\x1b\].*?(?:\x07|\x1b\\)|\x1b[()][0-9A-B]|\x1b[>=<]|\x1b\[[?]?[0-9;]*[hlsr]/g;
function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

type Props = {
  block: ContentBlock;
  input: Record<string, unknown>;
  isRunning: boolean;
};

export const BashToolBlock = observer(function BashToolBlock({ block, input, isRunning }: Props) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const command = typeof input['command'] === 'string' ? input['command'] : '';
  const description = typeof input['description'] === 'string' ? input['description'] : undefined;
  const displayOutput = stripAnsi(block.output ?? '');
  const firstCommandLine = command.split(/\r?\n/, 1)[0];

  useEffect(() => {
    if (!isRunning) return;
    const el = viewportRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [displayOutput, isRunning]);

  return (
    <ExpandableBlock
      block={block}
      className="my-1 rounded border border-border overflow-hidden font-mono text-xs min-w-0 max-w-full"
      triggerClassName="flex w-full items-center gap-2 px-3 py-2 bg-muted hover:bg-hover transition-colors text-left min-w-0"
      header={
        <>
          {isRunning && <span className="inline-block size-1.5 rounded-full bg-emerald-400 animate-pulse shrink-0" />}
          {block.isOpen ? (
            description && <span className="text-muted-foreground truncate text-[11px] min-w-0">{description}</span>
          ) : (
            <>
              <span className="text-emerald-400 select-none shrink-0">$</span>
              <span className="text-foreground truncate min-w-0">{firstCommandLine}</span>
            </>
          )}
        </>
      }
    >
      <ScrollArea
        className="bg-muted border-t border-border"
        viewportClassName="max-h-[400px]"
        viewportRef={viewportRef}
      >
        <div className="px-3 py-2 min-w-0 max-w-full">
          <div className="flex gap-1.5 min-w-0">
            <span className="text-emerald-400 select-none shrink-0">$</span>
            <span className="text-foreground whitespace-pre-wrap break-all min-w-0">{command}</span>
          </div>

          {displayOutput && (
            <pre className="text-muted-foreground whitespace-pre-wrap break-all mt-1 leading-relaxed min-w-0 max-w-full">
              {displayOutput}
            </pre>
          )}

          {isRunning && <span className="inline-block w-1.5 h-3.5 bg-emerald-400/70 animate-pulse mt-0.5" />}
        </div>
      </ScrollArea>
    </ExpandableBlock>
  );
});
