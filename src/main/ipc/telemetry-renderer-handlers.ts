import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import {
  getTelemetryState,
  handleRendererEmit,
  handleRendererReady,
  initRendererBridge,
  type RendererBridgeDeps,
} from '../telemetry/renderer-bridge';
import { withHostListener, withHostSender } from './host-sender';

/**
 * Renderer → main telemetry IPC (spec §6.2). Registered at module load in
 * src/main/index.ts, before any window exists, so no renderer message is
 * missed. All three are inert while telemetry is off.
 */
export function registerTelemetryRendererHandlers(deps: RendererBridgeDeps): void {
  initRendererBridge(deps);
  // Fire-and-forget batches; the bridge re-validates every item.
  // Closing windows may flush telemetry during `pagehide` after their
  // WebContents is destroyed; refuse those quietly (debug) without noisy
  // core:security warnings (#4991).
  ipcMain.on(
    IPC.TELEMETRY.EMIT,
    withHostListener((event, raw: unknown) => handleRendererEmit(event.sender, raw), IPC.TELEMETRY.EMIT, { quietTeardown: true }),
  );
  ipcMain.on(
    IPC.TELEMETRY.RENDERER_READY,
    withHostListener((event, marks: unknown) => handleRendererReady(event.sender, marks), IPC.TELEMETRY.RENDERER_READY, { quietTeardown: true }),
  );
  ipcMain.handle(IPC.TELEMETRY.GET_STATE, withHostSender(() => getTelemetryState(), IPC.TELEMETRY.GET_STATE));
}
