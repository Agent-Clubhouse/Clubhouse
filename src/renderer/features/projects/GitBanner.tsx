import { useState } from 'react';
import { NoticeBar, NoticeBarButton } from '../../components/NoticeBar';
import { useProjectStore } from '../../stores/projectStore';

export function GitBanner() {
  const { activeProjectId, projects, gitStatus, gitInit } = useProjectStore();
  const [dismissed, setDismissed] = useState<Record<string, boolean>>({});
  const [initing, setIniting] = useState(false);

  if (!activeProjectId) return null;
  const project = projects.find((p) => p.id === activeProjectId);
  if (!project) return null;

  const hasGit = gitStatus[activeProjectId];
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
