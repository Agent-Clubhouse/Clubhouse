import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { ZipListingPreview } from './ZipListingPreview';

it('shows traversal and markup-like names as inert text without links or extraction controls', () => {
  const entries = ['../../outside.txt', 'C:\\outside.txt', '<img src="https://invalid.test/x">'].map(name => ({ name, compressedSize: 5, uncompressedSize: 5, isDirectory: false }));
  const { container } = render(<ZipListingPreview preview={{ entries, entryCount: 3, truncated: false }} />);
  for (const entry of entries) expect(screen.getByText(entry.name)).toBeInTheDocument();
  expect(container.querySelector('a, img, iframe, button')).toBeNull();
  expect(screen.getByText(/no files are extracted or opened/)).toBeInTheDocument();
});

it('reports a bounded listing honestly when entries were omitted', () => {
  render(<ZipListingPreview preview={{ entries: [{ name: 'docs/', compressedSize: 0, uncompressedSize: 0, isDirectory: true }], entryCount: 1001, truncated: true }} />);
  expect(screen.getByText(/Showing 1 of 1,001 entries/)).toBeInTheDocument();
  expect(screen.getByText('Directory')).toBeInTheDocument();
});
