import { useEffect, useState, useCallback, useRef, useId } from 'react';
import { SkillEntry } from '../../../shared/types';
import { SettingsMonacoEditor } from '../../components/SettingsMonacoEditor';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { Tooltip } from '../../components/Tooltip';
import { useReportDirty } from './agentSettingsPages';
import { loadedState, type ReportedSkills } from './details/reported-skills';
import { MAX_LISTED_SKILLS } from '../../../shared/skills-folder';

interface Props {
  worktreePath: string;
  projectPath?: string;
  agentId?: string;
  disabled: boolean;
  refreshKey: number;
  pathLabel?: string;
  /** The page title already names the section (agent settings pages in the new chrome). */
  hideTitle?: boolean;
  /** Whether an open editor holds unsaved edits. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Items in the list, for the sidebar. */
  onCountChange?: (count: number) => void;
  /** The provider the agent runs on, by name ("Claude Code"). */
  providerName?: string;
  /** Whose folder this is: the agent's worktree, or the project's for an agent without one. */
  scope?: 'agent' | 'project';
  /** What the provider reported loaded for the running session (#2929). Never inferred from the files. */
  reported?: ReportedSkills;
}

type View = 'list' | 'create' | 'edit';

export function SkillsSection(props: Props) {
  return <SkillsTarget key={JSON.stringify([props.worktreePath, props.projectPath, props.agentId, props.pathLabel])} {...props} />;
}

function SkillsTarget({ worktreePath, projectPath, agentId, disabled, refreshKey, pathLabel, hideTitle, onDirtyChange, onCountChange, providerName = 'the provider', scope = 'agent', reported }: Props) {
  const evidenceId = useId();
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const [skills, setSkills] = useState<SkillEntry[]>([]);
  const [view, setView] = useState<View>('list');
  const [editingSkill, setEditingSkill] = useState<string | null>(null);
  const [editorContent, setEditorContent] = useState('');
  const [editorInitial, setEditorInitial] = useState('');
  const [skillName, setSkillName] = useState('');
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadSkills = useCallback(async () => {
    if (!worktreePath) return;
    try {
      const list = await window.clubhouse.agentSettings.listSkills(worktreePath, projectPath, agentId);
      if (!active.current) return;
      setSkills(list);
      onCountChange?.(list.length);
    } catch {
      if (active.current) setSkills([]);
    }
  }, [worktreePath, projectPath, agentId, onCountChange]);

  useEffect(() => {
    loadSkills();
  }, [loadSkills, refreshKey]);

  const editorDirty = view !== 'list' && (editorContent !== editorInitial || (view === 'create' && skillName.trim() !== ''));
  useReportDirty(onDirtyChange, editorDirty);

  const handleCreate = () => {
    setView('create');
    setSkillName('');
    setEditorContent('# Skill Name\n\nDescribe what this skill does.\n');
    setEditorInitial('# Skill Name\n\nDescribe what this skill does.\n');
  };

  const handleEdit = async (name: string) => {
    const content = await window.clubhouse.agentSettings.readSkillContent(worktreePath, name, projectPath, agentId);
    if (!active.current) return;
    setEditingSkill(name);
    setEditorContent(content);
    setEditorInitial(content);
    setView('edit');
  };

  const handleSaveNew = async () => {
    const name = skillName.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
    if (!name) return;
    setSaving(true);
    await window.clubhouse.agentSettings.writeSkillContent(worktreePath, name, editorContent, projectPath, agentId);
    if (!active.current) return;
    setSaving(false);
    setView('list');
    await loadSkills();
  };

  const handleSaveEdit = async () => {
    if (!editingSkill) return;
    setSaving(true);
    await window.clubhouse.agentSettings.writeSkillContent(worktreePath, editingSkill, editorContent, projectPath, agentId);
    if (!active.current) return;
    setSaving(false);
    setView('list');
    setEditingSkill(null);
    await loadSkills();
  };

  const handleDelete = async (name: string) => {
    setDeleting(true);
    try {
      await window.clubhouse.agentSettings.deleteSkill(worktreePath, name, projectPath, agentId);
      if (!active.current) return;
      setDeleteTarget(null);
      await loadSkills();
    } finally {
      if (active.current) setDeleting(false);
    }
  };

  const handleOpenFolder = (skillPath: string) => {
    window.clubhouse.file.showInFolder(skillPath);
  };

  // Editor view (create or edit)
  if (view === 'create' || view === 'edit') {
    const isCreate = view === 'create';
    return (
      <section className={hideTitle ? 'mt-3' : 'mt-[22px]'}>
        <div className="flex items-center justify-between gap-3 mb-2">
          <h3 className="text-[13px] font-semibold text-ctp-text">
            {isCreate ? 'New skill' : `Edit: ${editingSkill}`}
          </h3>
          <div className="flex gap-2">
            <Button
              kind="quiet"
              onClick={() => { setView('list'); setEditingSkill(null); }}
            >
              Cancel
            </Button>
            <Button
              kind="primary"
              onClick={isCreate ? handleSaveNew : handleSaveEdit}
              disabled={saving || (isCreate && !skillName.trim())}
            >
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>
        {isCreate && (
          <input
            value={skillName}
            onChange={(e) => setSkillName(e.target.value)}
            placeholder="skill-name (lowercase, hyphens)"
            className="w-full h-7 mb-2 rounded-md border border-surface-1 bg-ctp-crust px-2.5 text-xs text-ctp-text placeholder:text-ctp-overlay0 focus-ring"
            spellCheck={false}
          />
        )}
        <SettingsMonacoEditor
          value={editorContent}
          language="markdown"
          onChange={setEditorContent}
          height="280px"
          editorKey={isCreate ? 'new-skill' : `edit-${editingSkill}`}
        />
      </section>
    );
  }

  // List view
  return (
    <section className={hideTitle ? 'mt-3' : 'mt-[22px]'}>
      <div className="flex items-center justify-between gap-3 mb-2">
        <div>
          {!hideTitle && <h3 className="text-[13px] font-semibold text-ctp-text">Skills</h3>}
          <span className="text-xs text-ctp-overlay1 font-mono">{pathLabel || '.claude/skills/'}</span>
        </div>
        <Button
          kind="ghost"
          onClick={handleCreate}
          disabled={disabled}
        >
          New skill
        </Button>
      </div>

      <p className="text-xs text-ctp-overlay1 mb-2" data-testid="skills-evidence-note">
        Found on disk in {scope === 'agent' ? 'the agent’s folder' : 'the project folder'}. A skill shows as loaded only when {providerName} reports one by that name for the running session, and {providerName} doesn’t say which folder it came from.
      </p>
      {skills.length >= MAX_LISTED_SKILLS && (
        <p className="text-xs text-ctp-overlay1 mb-2" data-testid="skills-cap-note">Showing the first {MAX_LISTED_SKILLS} folders by name.</p>
      )}
      {skills.length === 0 ? (
        <p className="text-xs text-ctp-overlay1 py-2">No skills defined.</p>
      ) : (
        <div>
          {skills.map((skill, i) => (
            <div
              key={skill.name}
              className="min-h-[30px] py-1 flex items-center justify-between border-t border-surface-0"
            >
              <div className="min-w-0">
                <button
                  onClick={() => handleEdit(skill.name)}
                  className="block max-w-full text-[13px] text-ctp-text font-mono truncate hover:text-ctp-accent cursor-pointer transition-colors text-left"
                  title="Click to edit"
                  aria-describedby={`${evidenceId}-${i}`}
                >
                  {skill.name}
                  <span className="block text-[11px] text-ctp-overlay1 truncate" title={skill.path}>{skill.path}</span>
                </button>
                <span id={`${evidenceId}-${i}`} className="block text-[11px] text-ctp-overlay1" data-testid={`skill-evidence-${skill.name}`}>
                  {[
                    providerName.charAt(0).toUpperCase() + providerName.slice(1),
                    scope === 'agent' ? 'Agent folder' : 'Project folder',
                    skill.managed ? 'Managed by Clubhouse' : 'Not managed by Clubhouse',
                    loadedState(skill, reported?.report?.names) === 'reported' ? `${providerName} reports a skill by this name loaded` : 'Loaded: not confirmed',
                  ].join(' · ')}
                </span>
              </div>
              <div className="flex gap-1 flex-shrink-0 ml-2">
                <Tooltip content="Edit skill">
                  <Button
                    kind="quiet"
                    onClick={() => handleEdit(skill.name)}
                    disabled={disabled}
                    aria-label="Edit skill"
                    icon={(
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                        <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                      </svg>
                    )}
                  />
                </Tooltip>
                <Tooltip content="Open in file manager">
                  <Button
                    kind="quiet"
                    onClick={() => handleOpenFolder(skill.path)}
                    aria-label="Open in file manager"
                    icon={(
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                      </svg>
                    )}
                  />
                </Tooltip>
                <Tooltip content="Delete skill">
                  <Button
                    kind="quiet"
                    onClick={() => setDeleteTarget(skill.name)}
                    disabled={disabled}
                    aria-label="Delete skill"
                    icon={(
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M3 6h18" />
                        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
                        <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                      </svg>
                    )}
                  />
                </Tooltip>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Delete confirmation dialog */}
      <Modal
        open={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        busy={deleting}
        title="Delete skill"
        footer={(dismiss) => (
          <>
            <Button kind="quiet" onClick={dismiss} disabled={deleting}>
              Cancel
            </Button>
            <Button kind="danger-solid" onClick={() => handleDelete(deleteTarget!)} disabled={deleting}>
              Delete
            </Button>
          </>
        )}
      >
        <p className="text-xs text-ctp-subtext0 mb-1">
          Are you sure you want to delete <span className="font-mono text-ctp-text">{deleteTarget}</span>?
        </p>
        <p className="text-xs text-ctp-error">
          This will permanently delete the skill directory and cannot be undone.
        </p>
      </Modal>
    </section>
  );
}
