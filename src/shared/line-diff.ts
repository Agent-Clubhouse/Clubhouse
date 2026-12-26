/**
 * A line diff: lines only in one text, only in the other, and shared. Used
 * by the stale part edit dialog (#2897) and by Switch to plain (#2927) to
 * find what was added to a file since Clubhouse wrote it.
 */
export interface DiffLine {
  kind: 'same' | 'theirs' | 'yours';
  text: string;
}

/** Past this many line pairs, the diff shows their lines then yours rather than matching them up. */
const MAX_CELLS = 2_000_000;

/** Both texts as lines, and where the lines that differ start and end once the shared lines at either end are set aside. */
function differingLines(theirs: string, yours: string) {
  const a = theirs.split('\n');
  const b = yours.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  return { a, b, start, endA, endB };
}

/** Whether lineDiff gives up matching lines for these two texts, showing all of theirs then all of yours. */
export function lineDiffTooLarge(theirs: string, yours: string): boolean {
  const { start, endA, endB } = differingLines(theirs, yours);
  return (endA - start) * (endB - start) > MAX_CELLS;
}

/** A line diff from their version to yours: lines only in theirs, only in yours, and shared. */
export function lineDiff(theirs: string, yours: string): DiffLine[] {
  // Shared lines at either end need no table.
  const { a, b, start, endA, endB } = differingLines(theirs, yours);
  const head = a.slice(0, start).map((text): DiffLine => ({ kind: 'same', text }));
  const tail = a.slice(endA).map((text): DiffLine => ({ kind: 'same', text }));
  const ma = a.slice(start, endA);
  const mb = b.slice(start, endB);
  const n = ma.length;
  const m = mb.length;
  if (!n || !m || n * m > MAX_CELLS) {
    return [...head, ...ma.map((text): DiffLine => ({ kind: 'theirs', text })), ...mb.map((text): DiffLine => ({ kind: 'yours', text })), ...tail];
  }
  // Store suffix lengths contiguously so even a narrow diff uses one allocation.
  // A match has length at most min(n, m) <= sqrt(MAX_CELLS), well below 65535.
  const width = m + 1;
  const lcs = new Uint16Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    const row = i * width;
    const next = row + width;
    for (let j = m - 1; j >= 0; j--) {
      lcs[row + j] = ma[i] === mb[j] ? lcs[next + j + 1] + 1 : Math.max(lcs[next + j], lcs[row + j + 1]);
    }
  }
  const middle: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const cell = i * width + j;
    if (ma[i] === mb[j]) { middle.push({ kind: 'same', text: ma[i] }); i++; j++; }
    else if (lcs[cell + width] >= lcs[cell + 1]) { middle.push({ kind: 'theirs', text: ma[i] }); i++; }
    else { middle.push({ kind: 'yours', text: mb[j] }); j++; }
  }
  while (i < n) middle.push({ kind: 'theirs', text: ma[i++] });
  while (j < m) middle.push({ kind: 'yours', text: mb[j++] });
  return [...head, ...middle, ...tail];
}
