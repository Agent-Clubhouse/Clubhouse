import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useFilePreviewStore } from '../stores/filePreviewStore';

vi.mock('./FilePreviewHost', () => ({
  FilePreviewHost: () => <div data-testid="real-file-preview-host">Preview ready</div>,
}));

import { FilePreviewHost } from './LazyFilePreviewHost';

describe('LazyFilePreviewHost', () => {
  beforeEach(() => {
    useFilePreviewStore.getState().close();
  });

  it('renders nothing while no preview target is open', () => {
    const { container } = render(<FilePreviewHost />);
    expect(container).toBeEmptyDOMElement();
  });

  it('loads and renders FilePreviewHost once a preview target opens', async () => {
    render(<FilePreviewHost />);
    act(() => { useFilePreviewStore.getState().open({ path: '/tmp/readme.md' }); });
    expect(await screen.findByTestId('real-file-preview-host')).toBeInTheDocument();
  });
});
