import type { ReactNode } from 'react';
import { SectionHeading } from '../agentSettingsUi';
import type { AgentSettingsPage } from '../agentSettingsPages';

/** A page as the classic shell stacks it, where a request for that page can scroll to it. */
export function ClassicSection({ page, title, sub, children }: {
  page: AgentSettingsPage;
  title?: string;
  sub?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div id={`agent-settings-section-${page}`} data-testid={`agent-settings-section-${page}`}>
      {title && <SectionHeading title={title} sub={sub} />}
      {children}
    </div>
  );
}
