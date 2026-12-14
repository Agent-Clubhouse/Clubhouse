/**
 * Satellite Lock Overlay (#867)
 *
 * Full-screen overlay shown when a remote controller is connected.
 * Displays the controller's identity and provides disconnect/pause/disable actions.
 */
import React from 'react';
import { initialsTextColor } from '../../../shared/agent-avatar';
import { getAgentColorHex } from '../../../shared/name-generator';
import { Button } from '../../components/Button';

interface LockState {
  locked: boolean;
  paused: boolean;
  controllerAlias: string;
  controllerIcon: string;
  controllerColor: string;
  controllerFingerprint: string;
}

interface Props {
  lockState: LockState;
  onDisconnect: () => void;
  onPause: () => void;
  onDisableAndDisconnect: () => void;
  /** Pixel offset from the top to account for visible banners above. */
  bannerOffset?: number;
}


export const SatelliteLockOverlay = React.memo(function SatelliteLockOverlay({ lockState, onDisconnect, onPause, onDisableAndDisconnect, bannerOffset = 0 }: Props) {
  if (!lockState.locked) return null;

  const colorHex = getAgentColorHex(lockState.controllerColor);

  return (
    <div
      className={`fixed inset-0 z-canvas-overlay flex items-center justify-center transition-opacity ${
        lockState.paused ? 'bg-ctp-crust/25 pointer-events-none' : 'bg-ctp-crust/80'
      }`}
      style={{ backdropFilter: lockState.paused ? 'none' : 'blur(4px)' }}
    >
      {!lockState.paused && (
        <div className="flex flex-col items-center gap-6 text-center bg-ctp-mantle border border-surface-1 rounded-xl p-6 shadow-2xl">
          {/* Controller icon */}
          <div
            className="w-24 h-24 rounded-full flex items-center justify-center text-3xl font-bold shadow-lg"
            style={{ backgroundColor: colorHex, color: initialsTextColor(colorHex) }}
          >
            {lockState.controllerAlias.slice(0, 2).toUpperCase()}
          </div>

          {/* Controller info */}
          <div>
            <div className="text-xl font-semibold text-ctp-text">
              Controlled by {lockState.controllerAlias}
            </div>
            <div className="text-sm text-ctp-subtext1 font-mono mt-1">
              {lockState.controllerFingerprint}
            </div>
          </div>

          {/* Actions */}
          <div className="flex gap-3 mt-2">
            <Button kind="primary" onClick={onDisconnect}>
              Disconnect
            </Button>
            <Button kind="ghost" onClick={onPause}>
              Pause
            </Button>
            <Button kind="danger" onClick={onDisableAndDisconnect}>
              Disconnect and disable Annex
            </Button>
          </div>
        </div>
      )}

      {lockState.paused && (
        <div
          className="fixed right-4 pointer-events-auto transition-[top] duration-200 ease-in-out"
          data-testid="satellite-pause-floatie"
          style={{ top: `${48 + bannerOffset}px`, WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-ctp-mantle/95 border border-surface-1 backdrop-blur-sm">
            <div
              className="w-3 h-3 rounded-full"
              style={{ backgroundColor: colorHex }}
            />
            <span className="text-xs text-ctp-text">
              {lockState.controllerAlias} connected (paused)
            </span>
            <button
              onClick={onPause}
              className="text-xs text-ctp-text underline-offset-2 hover:underline transition-colors ml-1 cursor-pointer"
            >
              Resume
            </button>
          </div>
        </div>
      )}
    </div>
  );
});
