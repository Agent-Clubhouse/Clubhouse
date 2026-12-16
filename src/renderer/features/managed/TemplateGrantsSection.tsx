/**
 * A template's Clubhouse permissions (#2971, part of #2921): what agents made
 * from it may do through Clubhouse, over the defaults for what the template
 * makes (an orchestrator or not). Each row is Off, Ask first or Allow.
 * Use default removes an explicit own-view choice. Starting and removing
 * helpers follow Approvals above.
 */

import { useMemo } from 'react';
import { Button } from '../../components/Button';
import { grantKey, grantRows, isExplicitConnectionReadChoice, independentConnectionChoice, migrateConnectionReadRows, isHelperControlRow, type GrantChangeMode, type GrantRow, type TemplateGrant } from '../../../shared/agent-grant-changes';
import { defaultGrants } from '../../../shared/default-grants';
import { templateGrantFacts } from '../../../shared/grant-summary';
import type { ManagedTemplateSettings } from '../../../shared/managed-agents-types';
import { SectionHeading } from '../agents/agentSettingsUi';
import { GrantRowField, groupGrantRows } from '../agents/AgentGrantsSettings';
import { settingsHelp } from '../settings/SettingsLayout';

/** Set one independent permission; choosing its default removes the row. */
export function withTemplateRow(grants: readonly TemplateGrant[] | undefined, row: GrantRow, mode: GrantChangeMode, defaultMode: GrantChangeMode): TemplateGrant[] | undefined {
  const rest = migrateConnectionReadRows(grants).filter((g) => grantKey(g) !== grantKey(row));
  const next = mode === defaultMode && !isExplicitConnectionReadChoice({ ...row, mode }) ? rest : [...rest, independentConnectionChoice({ action: row.action, target: row.target, mode })];
  return next.length > 0 ? next : undefined;
}

export function TemplateGrantsSection({ settings, onChange }: {
  settings: Pick<ManagedTemplateSettings, 'orchestration' | 'grants'>;
  onChange: (grants: TemplateGrant[] | undefined) => void;
}) {
  const defaults = useMemo(() => defaultGrants(templateGrantFacts(settings.orchestration)), [settings.orchestration]);
  const groups = useMemo(() => {
    const template = (settings.grants ?? []).flatMap((g) => (g.mode === null ? [] : [{ ...g, mode: g.mode }]));
    return groupGrantRows(grantRows(defaults, { changes: [], template }));
  }, [defaults, settings.grants]);
  const pureDefault = (row: GrantRow): GrantChangeMode => defaults.find((g) => grantKey(g) === grantKey(row))?.mode ?? 'off';

  return (
    <div data-testid="managed-template-grants">
      <p className={`${settingsHelp} py-2`}>
        What agents made from this template can do to other agents, projects and the app through Clubhouse. Saving pushes a change to the agents you tick, under any change made on an agent itself.
        {' '}It's a guardrail on Clubhouse, not a sandbox.
      </p>
      {groups.map((group) => (
        <section key={group.key} aria-label={group.label} data-testid={`managed-template-grants-group-${group.key}`}>
          <SectionHeading title={group.label} />
          {group.rows.map((row) => (
            <div key={grantKey(row)}>
              <GrantRowField
                row={row}
                targetLabel={group.label}
                note={isHelperControlRow(row) ? 'Follows Approvals.' : undefined}
                mode={row.mode}
                disabled={false}
                error={undefined}
                onChange={(mode) => onChange(withTemplateRow(settings.grants, row, mode, pureDefault(row)))}
              />
              {row.action === 'connection.read' && row.target.kind === 'self' && settings.grants?.some((g) => grantKey(g) === grantKey(row)) && (
                <Button kind="quiet" className="mb-1" onClick={() => {
                  const rest = migrateConnectionReadRows(settings.grants).filter((g) => grantKey(g) !== grantKey(row));
                  onChange(rest.length ? rest : undefined);
                }}>Use default</Button>
              )}
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}
