import { useState } from 'react';
import { NoticeBar, NoticeBarButton } from '../../components/NoticeBar';
import { useProjectStore } from '../../stores/projectStore';

export function GitBanner() {
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const project = useProjectStore((s) => (activeProjectId ? s.projects.find((p) => p.id === activeProjectId) : undefined));
  const hasGit = useProjectStore((s) => (activeProjectId ? s.gitStatus[activeProjectId] : undefined));
  const gitInit = useProjectStore((s) => s.gitInit);
  const [dismissed, setDismissed] = useState<Record<string, boolean>>({});
  const [initing, setIniting] = useState(false);

  if (!activeProjectId || !project) return null;
  if (hasGit !== false || dismissed[activeProjectId]) return null;

  const handleGitInit = async () => {
    setIniting(true);
    await gitInit(activeProjectId, project.path);
    setIniting(false);
  };

  return (
    <NoticeBar tone="warning" icon="warning" onDismiss={() => setDismissed((d) => ({ ...d, [activeProjectId]: true }))}
      actions={(
        <NoticeBarButton tone="warning" onClick={handleGitInit} disabled={initing} className="disabled:opacity-50">
          {initing ? 'Initializing...' : 'git init'}
        </NoticeBarButton>
      )}
    >
      No git repository detected. Some features may not be available.
    </NoticeBar>
  );
}
