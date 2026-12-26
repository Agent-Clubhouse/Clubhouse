import React, { useEffect, useState } from 'react';
import type { HtmlPreviewState, HtmlPreviewTarget } from '../../shared/html-preview';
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
  const [view, setView] = useState<HtmlPreviewState>();
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [remember, setRemember] = useState<'' | 'file' | 'project'>('');
  // Stable primitive dependencies: a newly allocated target must not reopen the guest.
  const { path, root, projectId, agentId } = target;
  useEffect(() => {
    if (!api) return;
    let cancelled = false,
      id: string | undefined,
      timer: ReturnType<typeof setInterval> | undefined;
    setView(undefined);
    setFailure(undefined);
    setRemember('');
    void api.open({ source: content, target: { path, root, projectId, agentId } }).then(
      (next) => {
        id = next.id;
        if (cancelled) {
          void api.close(id);
          return;
        }
        setView(next);
        timer = setInterval(() => {
          void api.status(next.id).then(
            (state) => {
              if (!cancelled) setView(state);
            },
            () => {
              if (!cancelled) setFailure(unavailable);
            },
          );
        }, 500);
      },
      () => {
        if (!cancelled) setFailure(unavailable);
      },
    );
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
      if (id) void api.close(id);
    };
  }, [api, content, path, root, projectId, agentId]);
  const reason = !api
    ? unavailable
    : failure || (view?.state === 'unavailable' ? view.reason || unavailable : undefined);
  const allowRemote = async () => {
    if (!api || !view || busy) return;
    setBusy(true);
    try {
      setView(await api.allowRemote(view.id, remember || undefined));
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
      <div className="shrink-0 px-3 py-2 text-xs border-b border-surface-0 text-ctp-subtext0 flex flex-wrap items-center gap-2">
        <span>
          {view?.remote
            ? 'Remote content is allowed. The preview stays isolated.'
            : 'Remote content is blocked. Inline scripts and styles run in an isolated preview.'}
        </span>
        {!view?.remote && (
          <>
            <button type="button" onClick={() => void allowRemote()} disabled={!view || !!reason || busy}>
              Load remote content
            </button>
            {(view?.canRememberFile || view?.canRememberProject) && (
              <label>
                Remember choice{' '}
                <select
                  aria-label="Remember remote content"
                  value={remember}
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
        {view?.remembered && <span>Remembered choice. Revoke it in Settings → External editor → HTML previews.</span>}
      </div>
      <div className="shrink-0 px-3 py-1 text-xs text-ctp-subtext0">
        Loaded snapshot. Save Source edits to refresh Preview. Local companion files are unavailable.{' '}
        <button type="button" disabled={!api || busy} onClick={() => void fullView()}>
          Open in browser / full view (leaves sandbox)
        </button>
        <span>
          {' '}
          Opens a temporary HTML copy in your default browser.
          {partial ? ' This snapshot and browser copy are partial.' : ''}
        </span>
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
          className: 'flex flex-1 min-h-[200px] w-full bg-white',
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
