/** Sentence-case label for an effort id: "xhigh" → "Extra high"; other levels capitalised. */
export function effortWord(effort: string): string {
  if (effort === 'xhigh') return 'Extra high';
  return `${effort.charAt(0).toUpperCase()}${effort.slice(1)}`;
}
