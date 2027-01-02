import React, { useEffect, useId, useRef, useState } from 'react';
import { Button } from './Button';
import { GlobeIcon, ShieldIcon } from '../features/agents/chat/icons';
import type { HtmlPreviewState, HtmlPreviewTarget } from '../../shared/html-preview';

function samePreviewState(a: HtmlPreviewState | undefined, b: HtmlPreviewState): boolean {
  if (!a) return false;
  return (
    a.id === b.id &&
    a.partition === b.partition &&
    a.url === b.url &&
    a.remote === b.remote &&
    a.companionsAvailable === b.companionsAvailable &&
    a.state === b.state &&
    a.reason === b.reason &&
    a.remembered === b.remembered &&
    a.canRememberFile === b.canRememberFile &&
    a.canRememberProject === b.canRememberProject
  );
}
interface Props {
  content: string;
  identity: string;
  target: HtmlPreviewTarget;
  partial?: boolean;
}
const unavailable = 'This host cannot isolate HTML Preview safely. Source remains available.';
/** Each mount owns one main-registered guest. No HTML is inserted into the app document. */
export function HtmlPreview(props: Props) {
  return <HtmlPreviewView key={props.identity} {...props} />;
}
function HtmlPreviewView({ content, target, partial }: Props) {
  const api = window.clubhouse?.htmlPreview;
  const browserNote = useId();
  const [view, setView] = useState<HtmlPreviewState>();
  const viewRef = useRef<HtmlPreviewState | undefined>(undefined);
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [remember, setRemember] = useState<'' | 'file' | 'project'>('');
  // Stable primitive dependencies: a newly allocated target must not reopen the guest.
  const { path, root, projectId, agentId, selectedPath } = target;
  useEffect(() => {
    if (!api) return;
    let cancelled = false,
      inFlight = false,
      id: string | undefined,
      timer: ReturnType<typeof setInterval> | undefined;
    viewRef.current = undefined;
    setView(undefined);
    setFailure(undefined);
    setRemember('');
    const pollStatus = () => {
      if (cancelled || !id || document.hidden || inFlight) return;
      inFlight = true;
      void api.status(id).then(
        (state) => {
          if (!cancelled && !samePreviewState(viewRef.current, state)) {
            viewRef.current = state;
            setView(state);
          }
        },
        () => {
          if (!cancelled) setFailure(unavailable);
        },
      ).finally(() => {
        inFlight = false;
      });
    };
    const onVisibilityChange = () => {
      if (!document.hidden) pollStatus();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    void api.open({ source: content, target: { path, root, projectId, agentId, ...(selectedPath && { selectedPath }) } }).then(
      (next) => {
        id = next.id;
        if (cancelled) {
          void api.close(id);
          return;
        }
        viewRef.current = next;
        setView(next);
        timer = setInterval(pollStatus, 500);
      },
      () => {
        if (!cancelled) setFailure(unavailable);
      },
    );
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (timer) clearInterval(timer);
      if (id) void api.close(id);
    };
  }, [api, content, path, root, projectId, agentId, selectedPath]);
  const reason = !api
    ? unavailable
    : failure || (view?.state === 'unavailable' ? view.reason || unavailable : undefined);
  const allowRemote = async () => {
    if (!api || !view || busy) return;
    setBusy(true);
    try {
      const next = await api.allowRemote(view.id, remember || undefined);
      viewRef.current = next;
      setView(next);
    } catch {
      // telemetry-exempt: private HTML/source/identity errors are represented by bounded UI reasons.
      setFailure('Remote content could not be enabled. Source remains available.');
    } finally {
      setBusy(false);
    }
  };
  const fullView = async () => {
    if (!api || busy) return;
    setBusy(true);
    try {
      await api.fullView({ source: content, target: { path, root, projectId, agentId } });
    } catch {
      // telemetry-exempt: private HTML/source/identity errors are represented by bounded UI reasons.
      setFailure('The browser could not open this snapshot. Source remains available.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      className="flex flex-col h-full min-h-0 overflow-auto"
      data-testid="html-preview"
      data-html-preview-state={reason ? 'unavailable' : view?.state || 'starting'}
    >
      <div className="shrink-0 border-b border-surface-0 bg-ctp-mantle px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span aria-live="polite" className="inline-flex items-center gap-1.5 rounded-md bg-surface-0 px-2 py-0.5 font-medium text-ctp-text">
            <ShieldIcon size={13} />
            Isolated preview · Remote content {view?.remote ? 'allowed' : 'blocked'}
          </span>
          {view && <span className="text-ctp-subtext0">
            {view.companionsAvailable ? 'Local companion files available' : 'Local companion files unavailable'}
          </span>}
          {view?.remembered && <span className="text-ctp-subtext0" title="Revoke it in Settings → External editor → HTML previews.">
            Remembered choice
            <span className="sr-only">. Revoke it in Settings → External editor → HTML previews.</span>
          </span>}
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
          {!view?.remote && (
            <>
              <Button onClick={() => void allowRemote()} disabled={!view || !!reason || busy}
                title="Allows public resources to receive data from this preview">
                Load remote content
              </Button>
              {(view?.canRememberFile || view?.canRememberProject) && (
                <label className="inline-flex min-w-0 items-center">
                  <span className="sr-only">Remember choice</span>
                  <select
                    aria-label="Remember remote content"
                    className="focus-ring max-w-full cursor-pointer rounded-md border border-surface-1 bg-surface-0 px-2 py-1 text-xs text-ctp-text hover:bg-surface-1 [field-sizing:content]"
                    value={remember}
                    disabled={busy || !!reason}
                    onChange={(event) => setRemember(event.target.value as typeof remember)}
                  >
                    <option value="">This view only</option>
                    {view.canRememberFile && <option value="file">Remember for this file</option>}
                    {view.canRememberProject && <option value="project">Remember for this project</option>}
                  </select>
                </label>
              )}
            </>
          )}
          <div className="flex min-w-0 items-center gap-1">
            <Button kind="quiet" icon={<GlobeIcon />} aria-label="Open in browser / full view (leaves sandbox)"
              aria-describedby={browserNote} disabled={!api || busy} onClick={() => void fullView()}>
              Open in browser
            </Button>
            <span id={browserNote} className="min-w-0 text-[11px] leading-tight text-ctp-subtext0">
              Leaves sandbox — opens a temporary {partial ? 'partial ' : ''}copy
            </span>
          </div>
        </div>
      </div>
      {reason ? (
        <div role="status" className="p-3 text-xs text-ctp-subtext0">
          {reason}
        </div>
      ) : view ? (
        React.createElement('webview', {
          key: view.id,
          title: 'HTML preview',
          partition: view.partition,
          src: view.url,
          className: 'flex flex-1 min-h-[200px] w-full bg-ctp-base',
          'data-testid': 'html-preview-guest',
        })
      ) : (
        <div role="status" className="p-3 text-xs">
          Preparing isolated HTML Preview…
        </div>
      )}
    </div>
  );
}
