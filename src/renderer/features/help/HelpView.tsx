import { useUIStore } from '../../stores/uiStore';
import { useHelpSections, resolveHelpSelection } from './useHelpSections';
import { HelpContentPane } from './HelpContentPane';

/**
 * Help in the pane. The sidebar lists topics and search results
 * (chrome/sidebar/HelpNav.tsx), so the pane is only the article.
 */
export function HelpView() {
  const helpSectionId = useUIStore((s) => s.helpSectionId);
  const helpTopicId = useUIStore((s) => s.helpTopicId);
  const { all } = useHelpSections();
  const { topic } = resolveHelpSelection(all, helpSectionId, helpTopicId, true);
  return <HelpContentPane markdown={topic?.content ?? null} />;
}
