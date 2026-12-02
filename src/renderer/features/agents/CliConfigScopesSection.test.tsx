import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { CliConfigScopesSection } from './CliConfigScopesSection';
import type { CliConfigScopes } from '../../../shared/cli-config-scopes';
import { reportChromeActionFailed } from '../../chrome/telemetry';
vi.mock('../../chrome/telemetry', () => ({ reportChromeFeature: vi.fn(), reportChromeActionFailed: vi.fn() }));
const snapshot: CliConfigScopes = { status: 'ok', scopes: [
  { scope: 'managed', owner: 'admin', readOnly: true, label: 'Managed policy file', file: '/policy/managed-settings.json', state: 'ok', values: [{ key: 'model', value: '[redacted]' }] },
  { scope: 'global', owner: 'user', readOnly: true, label: 'Global user configuration', file: '/user/settings.json', state: 'ok', values: [{ key: 'theme', value: '"dark"' }] },
] };
const props = { projectPath: '/project', agentId: 'agent', refreshKey: 0 };
beforeEach(() => { vi.clearAllMocks(); window.clubhouse.agentSettings.readCliConfigScopes = vi.fn(async () => snapshot); });
it('separately labels managed/global provenance and offers no edit, env or auth control', async () => {
  render(<CliConfigScopesSection {...props} />); await screen.findByText('Managed / admin — Managed policy file');
  expect(screen.getByText('Global / user — Global user configuration')).toBeInTheDocument(); expect(screen.getByText('Source: /user/settings.json')).toBeInTheDocument(); expect(screen.getByText('Source: /policy/managed-settings.json')).toBeInTheDocument();
  expect(screen.getByText('Admin-owned scope · Read-only')).toBeInTheDocument(); expect(screen.getByText('User-owned scope · Read-only')).toBeInTheDocument(); expect(screen.getByText('[redacted]')).toBeInTheDocument();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument(); expect(screen.queryByRole('button', { name: /save/i })).not.toBeInTheDocument();
  expect(window.clubhouse.agentSettings.readCliConfigScopes).toHaveBeenCalledExactlyOnceWith('/project', 'agent');
});
it.each(['missing', 'invalid', 'unsafe', 'too-large', 'unreadable'] as const)('shows the explicit %s state without an empty-config success', async state => {
  vi.mocked(window.clubhouse.agentSettings.readCliConfigScopes).mockResolvedValue({ status: 'ok', scopes: [{ ...snapshot.scopes[0], state, values: [] }] });
  render(<CliConfigScopesSection {...props} />); expect(await screen.findByText(state === 'missing' ? /No file at this source/ : `File snapshot unavailable (${state}).`)).toBeInTheDocument();
  if (state !== 'missing') expect(reportChromeActionFailed).toHaveBeenCalledExactlyOnceWith('agent_cli_config_read', expect.any(Error));
});
it('reports only a bounded synthetic telemetry error and supports an explicit read retry', async () => {
  vi.mocked(window.clubhouse.agentSettings.readCliConfigScopes).mockRejectedValueOnce(new Error('SECRET_NATIVE_PATH'));
  render(<CliConfigScopesSection {...props} />); await screen.findByRole('alert'); expect(document.body).not.toHaveTextContent('SECRET_NATIVE_PATH');
  expect(vi.mocked(reportChromeActionFailed).mock.calls[0][1]).toHaveProperty('message', 'CLI configuration snapshot unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Read configuration scopes again' })); await screen.findByText('Source: /user/settings.json');
});
it.each(['selection', 'unmount'])('withholds stale source provenance after %s', async kind => {
  let release!: (value: CliConfigScopes) => void; vi.mocked(window.clubhouse.agentSettings.readCliConfigScopes).mockReturnValueOnce(new Promise(r => { release = r; }));
  const view = render(<CliConfigScopesSection {...props} />); if (kind === 'unmount') view.unmount(); else view.rerender(<CliConfigScopesSection {...props} agentId="other" />);
  await act(async () => { release({ ...snapshot, scopes: [{ ...snapshot.scopes[0], file: '/PRIVATE_OLD_SOURCE' }] }); });
  expect(document.body).not.toHaveTextContent('PRIVATE_OLD_SOURCE');
});
