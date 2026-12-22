import { act, fireEvent, render, screen } from '@testing-library/react';
import { Component, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { lazyView } from './lazy-view';

const rendererLog = vi.hoisted(() => vi.fn());
vi.mock('../plugins/renderer-logger', () => ({ rendererLog }));

const Page = ({ title }: { title: string }) => <h1>{title}</h1>;

describe('lazyView', () => {
  it('shows a status until the code arrives, then the view with its props', async () => {
    let arrive!: (view: typeof Page) => void;
    const load = vi.fn(() => new Promise<typeof Page>((resolve) => { arrive = resolve; }));
    const Lazy = lazyView('Page', load);
    expect(load).not.toHaveBeenCalled();
    render(<Lazy title="Updates" />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    await act(async () => arrive(Page));
    expect(screen.getByRole('heading')).toHaveTextContent('Updates');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('renders at once on later opens and after preload, loading only once', async () => {
    const load = vi.fn(async () => Page);
    const Lazy = lazyView('Page', load);
    await Lazy.preload();
    const first = render(<Lazy title="One" />);
    expect(screen.getByRole('heading')).toHaveTextContent('One');
    first.unmount();
    render(<Lazy title="Two" />);
    expect(screen.getByRole('heading')).toHaveTextContent('Two');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('says so when the code cannot load, and tries again on request', async () => {
    const load = vi.fn<() => Promise<typeof Page>>().mockRejectedValueOnce(new Error('chunk missing')).mockResolvedValue(Page);
    const Lazy = lazyView('Settings', load);
    render(<Lazy title="Display" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Settings.');
    expect(rendererLog).toHaveBeenCalledWith('core:renderer', 'error', 'Could not load a view', { meta: { view: 'Settings', error: 'chunk missing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading')).toHaveTextContent('Display');
  });

  it("leaves the view's own errors to the error boundary around it", async () => {
    class Boundary extends Component<{ children: ReactNode }, { message: string }> {
      state = { message: '' };
      static getDerivedStateFromError(err: Error) { return { message: err.message }; }
      render() { return this.state.message ? <p>caught {this.state.message}</p> : this.props.children; }
    }
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const Lazy = lazyView('Page', async () => function Broken(): ReactNode { throw new Error('page bug'); });
    render(<Boundary><Lazy /></Boundary>);
    expect(await screen.findByText('caught page bug')).toBeInTheDocument();
    quiet.mockRestore();
  });
});
