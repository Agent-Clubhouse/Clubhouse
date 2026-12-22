import { render, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const rendererLog = vi.hoisted(() => vi.fn());
vi.mock('../../../../plugins/renderer-logger', () => ({ rendererLog }));
vi.mock('../indicator-v3/CosmicIndicatorV3', () => { throw new Error('chunk missing'); });

import { CallIndicator } from './CallIndicator';

describe('the call indicator when its drawing code cannot load', () => {
  it('leaves its place empty and says so in the log', async () => {
    const { container } = render(
      <CallIndicator agent={null} name="Dispatcher" status="active" speaking={false} muted={false} reducedMotion getLevel={() => 0} />,
    );
    expect(container).toBeEmptyDOMElement();
    await waitFor(() => expect(rendererLog).toHaveBeenCalledWith('core:renderer', 'error', 'Could not load a view', expect.objectContaining({ meta: expect.objectContaining({ view: 'the call indicator' }) })));
    expect(container).toBeEmptyDOMElement();
  });
});
