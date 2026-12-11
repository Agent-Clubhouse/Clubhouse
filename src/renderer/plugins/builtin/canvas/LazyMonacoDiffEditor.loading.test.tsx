import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { LazyMonacoDiffEditor } from './LazyMonacoDiffEditor';

const chunk = vi.hoisted(() => {
  let release: () => void = () => undefined;
  const pending = new Promise<void>(resolve => { release = () => resolve(); });
  return { pending, release: () => release() };
});
vi.mock('./MonacoDiffEditor', async () => {
  await chunk.pending;
  return { MonacoDiffEditor: () => React.createElement('div', {}, 'Loaded diff') };
});

it('keeps the same diff loading message until the lazy chunk resolves', async () => {
  render(<LazyMonacoDiffEditor original="before" modified="after" filePath="sample.ts" />);
  expect(screen.getByRole('status')).toHaveTextContent('Loading diff...');
  expect(screen.queryByText('Loading editor…')).not.toBeInTheDocument();
  await act(async () => { chunk.release(); });
  expect(await screen.findByText('Loaded diff')).toBeVisible();
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
});
