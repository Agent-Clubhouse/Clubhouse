import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { AzureVoiceResourceField } from './AzureVoiceResourceField';
import type { VoiceSettingsState } from '../../../shared/voice';
import type { AzureVoiceResourceList, AzureVoiceResourceSummary } from '../../../shared/voice-azure-resource';

const TENANT = 'aaaaaaaa-0000-4000-8000-000000000001';
const sub = (n: number) => `11111111-0000-4000-8000-${String(n).padStart(12, '0')}`;
const resource = (n: number, group: string, name: string): AzureVoiceResourceSummary => ({
  resourceId: `/subscriptions/${sub(n)}/resourceGroups/${group}/providers/Microsoft.CognitiveServices/accounts/${name}`,
  name,
  resourceGroup: group,
  subscriptionId: sub(n),
  subscriptionName: `Subscription ${n}`,
  location: 'eastus2',
});
const LIST: AzureVoiceResourceList = {
  ok: true,
  resources: [resource(1, 'rg-a', 'alpha'), resource(1, 'rg-b', 'beta'), resource(2, 'rg-a', 'gamma')],
  unreadableSubscriptions: 3,
  uncheckedSubscriptions: 0,
  signInTenants: [],
};
const STATE: VoiceSettingsState = { enabled: true, disclosureAccepted: false, provider: 'azure-voice-live', providers: [] };

const listAzureResources = vi.fn<(refresh: boolean) => Promise<AzureVoiceResourceList>>();
const selectAzureResource = vi.fn<(u: { resourceId: string }) => Promise<VoiceSettingsState>>();
const onChanged = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  listAzureResources.mockResolvedValue(LIST);
  selectAzureResource.mockResolvedValue(STATE);
  const w = window as unknown as { clubhouse?: Record<string, unknown> };
  w.clubhouse = { ...w.clubhouse, voice: { listAzureResources, selectAzureResource } };
});

const field = (props: Partial<Parameters<typeof AzureVoiceResourceField>[0]> = {}) =>
  render(<AzureVoiceResourceField resource={undefined} disabled={false} onChanged={onChanged} {...props} />);

it('lists nothing until asked, then groups by subscription and resource group and picks one', async () => {
  field();
  expect(listAzureResources).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Browse resources' }));
  const first = await screen.findByRole('group', { name: 'Subscription 1' });
  expect(listAzureResources).toHaveBeenCalledWith(false);
  expect(first).toHaveTextContent(/rg-a.*alpha.*rg-b.*beta/);
  expect(screen.getByRole('group', { name: 'Subscription 2' })).toHaveTextContent('gamma');
  expect(screen.getByText('3 subscriptions couldn’t be read.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /gamma/ }));
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith(STATE));
  expect(selectAzureResource).toHaveBeenCalledWith({ resourceId: resource(2, 'rg-a', 'gamma').resourceId });
});

it('searches by name, group or subscription, and refreshes on request', async () => {
  field();
  fireEvent.click(screen.getByRole('button', { name: 'Browse resources' }));
  const search = await screen.findByRole('searchbox', { name: 'Search resources' });
  fireEvent.change(search, { target: { value: 'subscription 1 rg-b' } });
  expect(screen.getByRole('button', { name: /beta/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /alpha|gamma/ })).toBeNull();
  fireEvent.change(search, { target: { value: 'zzz' } });
  expect(screen.getByText('No resource matches.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(listAzureResources).toHaveBeenLastCalledWith(true));
});

it('takes a pasted resource ID without listing, and shows main’s refusal plainly', async () => {
  field();
  const input = screen.getByLabelText('Azure resource ID');
  fireEvent.change(input, { target: { value: 'nope' } });
  fireEvent.click(screen.getByRole('button', { name: 'Use' }));
  expect(screen.getByRole('alert')).toHaveTextContent('Enter a full resource ID');
  expect(selectAzureResource).not.toHaveBeenCalled();

  selectAzureResource.mockRejectedValueOnce(new Error(`Error invoking remote method 'voice:select-azure-resource': Error: Run az login --tenant ${TENANT}, then try again.`));
  fireEvent.change(input, { target: { value: `  ${resource(1, 'rg', 'pasted').resourceId}  ` } });
  fireEvent.click(screen.getByRole('button', { name: 'Use' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(`Run az login --tenant ${TENANT}, then try again.`));
  expect(selectAzureResource).toHaveBeenCalledWith({ resourceId: resource(1, 'rg', 'pasted').resourceId });
  expect(onChanged).not.toHaveBeenCalled();
  expect(listAzureResources).not.toHaveBeenCalled();
});

it('shows the chosen resource with its tenant, and can stop using it', async () => {
  field({ resource: { resourceId: resource(1, 'rg-a', 'alpha').resourceId, tenantId: TENANT } });
  const chosen = screen.getByTestId('voice-azure-resource-chosen');
  expect(chosen).toHaveTextContent('alpha');
  expect(chosen).toHaveTextContent(`Tenant ${TENANT}`);
  fireEvent.click(screen.getByRole('button', { name: 'Stop using' }));
  await waitFor(() => expect(selectAzureResource).toHaveBeenCalledWith({ resourceId: '' }));
});

it('says how to include a tenant that needs sign-in, and shows a listing failure', async () => {
  listAzureResources.mockResolvedValueOnce({ ...LIST, signInTenants: [TENANT] } as AzureVoiceResourceList);
  const { unmount } = field();
  fireEvent.click(screen.getByRole('button', { name: 'Browse resources' }));
  expect(await screen.findByText(new RegExp(`az login --tenant ${TENANT}`))).toBeInTheDocument();
  unmount();
  listAzureResources.mockResolvedValueOnce({ ok: false, message: 'Azure CLI (az) was not found on this computer.' });
  field();
  fireEvent.click(screen.getByRole('button', { name: 'Browse resources' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('was not found');
});

it('does nothing while voice settings are locked', () => {
  field({ disabled: true });
  expect(screen.getByLabelText('Azure resource ID')).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Browse resources' })).toBeDisabled();
});
