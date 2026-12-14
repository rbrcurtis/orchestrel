// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { SearchBar } from './SearchBar';

function Harness() {
  const [value, setValue] = useState('');
  return <SearchBar value={value} onChange={setValue} />;
}

describe('SearchBar', () => {
  it('clearing with the X keeps focus in the search input', () => {
    render(<Harness />);
    const input = screen.getByPlaceholderText('Search cards...') as HTMLInputElement;
    input.focus();
    fireEvent.change(input, { target: { value: 'card' } });
    expect(input.value).toBe('card');

    const x = document.querySelector('button')!;
    fireEvent.pointerDown(x);
    fireEvent.click(x);

    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
  });
});
