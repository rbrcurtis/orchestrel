import { observer } from 'mobx-react-lite';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible';
import type { ContentBlock } from '~/lib/message-accumulator';

type Props = {
  block: ContentBlock;
  className: string;
  triggerClassName: string;
  header: React.ReactNode;
  children: React.ReactNode;
};

export const ExpandableBlock = observer(function ExpandableBlock({
  block,
  className,
  triggerClassName,
  header,
  children,
}: Props) {
  return (
    <Collapsible
      open={block.isOpen}
      onOpenChange={(isOpen) => {
        block.isOpen = isOpen;
      }}
      className={className}
    >
      <CollapsibleTrigger className={triggerClassName}>
        {block.isOpen ? <ChevronDown className="size-3 shrink-0" /> : <ChevronRight className="size-3 shrink-0" />}
        {header}
      </CollapsibleTrigger>
      <CollapsibleContent>{children}</CollapsibleContent>
    </Collapsible>
  );
});
