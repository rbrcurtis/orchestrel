import { forwardRef, useRef } from 'react';
import { Search, X } from 'lucide-react';
import { Input } from '~/components/ui/input';
import { Button } from '~/components/ui/button';

interface SearchBarProps {
  value: string;
  onChange: (value: string) => void;
}

export const SearchBar = forwardRef<HTMLInputElement, SearchBarProps>(function SearchBar({ value, onChange }, ref) {
  const inputRef = useRef<HTMLInputElement>(null);
  const setInputRef = (node: HTMLInputElement | null) => {
    inputRef.current = node;
    if (typeof ref === 'function') ref(node);
    else if (ref) ref.current = node;
  };
  const clear = () => {
    onChange('');
    inputRef.current?.focus();
  };

  return (
    <div className="relative min-w-0 flex-1 sm:max-w-sm">
      <Search className="absolute left-2.5 sm:left-3 top-1/2 -translate-y-1/2 size-4 text-muted-foreground pointer-events-none" />
      <Input
        ref={setInputRef}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && value) clear();
        }}
        placeholder="Search cards..."
        className="pl-9 sm:pl-10 pr-8"
      />
      {value && (
        <Button
          variant="ghost"
          size="icon-xs"
          className="absolute right-1 top-1/2 -translate-y-1/2 text-muted-foreground"
          onPointerDown={(e) => e.preventDefault()}
          onClick={clear}
        >
          <X className="size-3" />
        </Button>
      )}
    </div>
  );
});
