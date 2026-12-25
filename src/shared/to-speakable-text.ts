export function toSpeakableText(markdown: string): string {
  let text = markdown.replace(/\r\n?/g, '\n');
  text = text.replace(/^```[^\n]*$/gm, '');
  text = text.replace(/^~~~[^\n]*$/gm, '');
  text = text.replace(/^[ \t|:-]*-[ \t|:-]*$/gm, '');
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  text = text.replace(/^\s{0,3}>\s?/gm, '');
  text = text.replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/gm, '');
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  text = text.replace(/`([^`\n]+)`/g, '$1');
  text = text.replace(/(\*\*|__|~~)(?=\S)(.*?\S)\1/g, '$2');
  text = text.replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\*)/g, '$1$2');
  text = text.replace(/(^|[^\w_])_(?=\S)([^_\n]*?\S)_(?!\w)/g, '$1$2');
  text = text.replace(/<[^>]+>/g, ' ');
  text = text.replace(/\|/g, ' ');
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, '$1');
  return text.replace(/\s+/g, ' ').trim();
}
