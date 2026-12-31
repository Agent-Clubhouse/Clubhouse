import { ipcRenderer } from 'electron';
import type { IPC } from '../shared/ipc-channels';

type Channels = typeof IPC;
type Channel = { [Group in keyof Channels]: Channels[Group][keyof Channels[Group]] }[keyof Channels];
type InvokeResult = Awaited<ReturnType<typeof ipcRenderer.invoke>>;

/**
 * A fixed-channel request with no argument conversion. Each bridge method
 * forwards exactly its declared slots, including undefined for omitted options.
 * An extra argument from the renderer must never reach the handler.
 */
export function request<Args extends [unknown?, unknown?, unknown?, unknown?, unknown?], Result = InvokeResult>(
  channel: Channel,
  arity: Required<Args>['length'],
): (...args: Args) => Promise<Result>;
export function request(channel: string, arity: number) {
  switch (arity) {
    case 0: return () => ipcRenderer.invoke(channel);
    case 1: return (a: unknown) => ipcRenderer.invoke(channel, a);
    case 2: return (a: unknown, b: unknown) => ipcRenderer.invoke(channel, a, b);
    case 3: return (a: unknown, b: unknown, c: unknown) => ipcRenderer.invoke(channel, a, b, c);
    case 4: return (a: unknown, b: unknown, c: unknown, d: unknown) => ipcRenderer.invoke(channel, a, b, c, d);
    case 5: return (a: unknown, b: unknown, c: unknown, d: unknown, e: unknown) => ipcRenderer.invoke(channel, a, b, c, d, e);
    default: throw new RangeError('Unsupported IPC request arity');
  }
}
