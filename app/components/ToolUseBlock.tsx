import { observer } from 'mobx-react-lite';
import { Badge } from '~/components/ui/badge';
import { ScrollArea } from '~/components/ui/scroll-area';
import type { ContentBlock } from '~/lib/message-accumulator';
import { ExpandableBlock } from './ExpandableBlock';

type Props = {
  block: ContentBlock;
  input: Record<string, unknown>;
};

const toolVariants: Record<string, 'default' | 'secondary' | 'outline' | 'destructive'> = {
  Bash: 'default',
  Read: 'secondary',
  Edit: 'secondary',
  Write: 'secondary',
  Grep: 'outline',
  Glob: 'outline',
};

export const ToolUseBlock = observer(function ToolUseBlock({ block, input }: Props) {
  const name = block.name ?? '';
  const variant = toolVariants[name] ?? 'secondary';

  return (
    <ExpandableBlock
      block={block}
      className="rounded border border-border overflow-hidden my-1 min-w-0 max-w-full"
      triggerClassName="w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs font-medium bg-muted hover:bg-hover transition-colors min-w-0"
      header={
        <>
          <Badge variant={variant} className="text-xs font-mono shrink-0">
            {name}
          </Badge>
          {!block.isOpen && (
            <span className="text-[11px] font-mono text-muted-foreground truncate min-w-0">
              {summarizeInput(name, input)}
            </span>
          )}
        </>
      }
    >
      <ScrollArea className="bg-muted" viewportClassName="max-h-[400px]">
        <div className="p-2 space-y-2 min-w-0">
          <div className="min-w-0">
            <div className="text-[10px] uppercase tracking-wide text-muted-foreground mb-1">Input</div>
            <pre className="text-xs font-mono whitespace-pre-wrap break-all text-foreground min-w-0">
              {formatInput(input)}
            </pre>
          </div>
          {block.output != null && (
            <div className="min-w-0">
              <div className="text-[10px] uppercase tracking-wide text-muted-foreground mb-1">Output</div>
              <pre className="text-xs font-mono whitespace-pre-wrap break-all text-foreground min-w-0">{block.output}</pre>
            </div>
          )}
        </div>
      </ScrollArea>
    </ExpandableBlock>
  );
});

function summarizeInput(name: string, input: Record<string, unknown>): string {
  const str = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '');
  switch (name) {
    case 'Bash': {
      const cmd = str('command');
      return cmd.length > 80 ? cmd.slice(0, 77) + '...' : cmd;
    }
    case 'Read':
    case 'Write':
      return shortPath(str('file_path'));
    case 'Edit':
      return shortPath(str('file_path'));
    case 'Grep':
      return str('pattern');
    case 'Glob':
      return str('pattern');
    case 'WebFetch':
      return str('url');
    case 'Agent':
      return str('description');
    default: {
      const first = Object.values(input).find((v) => typeof v === 'string') as string | undefined;
      return first ? (first.length > 60 ? first.slice(0, 57) + '...' : first) : '';
    }
  }
}

function shortPath(p: string): string {
  if (!p) return '';
  const parts = p.split('/');
  return parts.length > 2 ? parts.slice(-2).join('/') : p;
}

function formatInput(input: Record<string, unknown>): string {
  const keys = Object.keys(input);
  if (keys.length === 1 && typeof input[keys[0]] === 'string') {
    return input[keys[0]] as string;
  }
  return JSON.stringify(input, null, 2);
}
