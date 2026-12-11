import React from 'react';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { LazyMonacoDiffEditor } from './LazyMonacoDiffEditor';

vi.mock('./MonacoDiffEditor', async () => { throw new Error('ChunkLoadError: missing local file'); });

it('contains a rejected diff import inside the viewer and keeps surrounding UI', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  render(<><button>Project navigation</button><LazyMonacoDiffEditor original="before" modified="after" filePath="sample.ts" /></>);
  expect(screen.getByRole('status')).toHaveTextContent('Loading diff...');
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the diff viewer');
  expect(screen.getByRole('button', { name: 'Project navigation' })).toBeVisible();
});
