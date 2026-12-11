import { Button } from '../../components/Button';
import { rendererLog } from '../../plugins/renderer-logger';
import { useProjectStore } from '../../stores/projectStore';

/** Shown instead of first run when the project list could not be read (#4474). */
export function ProjectListUnreadable() {
  const loadProjects = useProjectStore((s) => s.loadProjects);
  const retry = () => {
    loadProjects().catch((err: unknown) => {
      rendererLog('core:project-store', 'warn', 'Still could not read the project list', {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
    });
  };
  return (
    <div className="h-full flex flex-col items-center justify-center p-8 text-center" role="alert" data-testid="project-list-unreadable">
      <h1 className="text-base font-semibold text-ctp-text mb-1">Couldn’t read the project list</h1>
      <p className="text-sm text-ctp-subtext0 mb-5 max-w-xs">
        Your projects are still on disk. Try again, or restart Clubhouse.
      </p>
      <Button kind="primary" onClick={retry}>Try again</Button>
    </div>
  );
}
