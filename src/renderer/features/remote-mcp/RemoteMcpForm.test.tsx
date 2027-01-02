import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultRemoteMcpInput, type RemoteMcpServerInput } from '../../../shared/remote-mcp';
import { RemoteMcpForm } from './RemoteMcpForm';

afterEach(cleanup);

function makeInitial(overrides: Partial<RemoteMcpServerInput> = {}): RemoteMcpServerInput {
  const base = defaultRemoteMcpInput();
  return {
    ...base,
    ...overrides,
    wake: overrides.wake ? { ...base.wake, ...overrides.wake } : base.wake,
  };
}

function renderForm(props: Partial<Parameters<typeof RemoteMcpForm>[0]> = {}) {
  const onSave = vi.fn();
  const onCancel = vi.fn();
  const view = render(
    <RemoteMcpForm
      initial={makeInitial()}
      signedIn={false}
      agentName="scout"
      saving={false}
      saveError={null}
      onSave={onSave}
      onCancel={onCancel}
      {...props}
    />,
  );
  return { ...view, onSave, onCancel };
}

const setField = (label: string | RegExp, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};

const submitForm = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
};

describe('RemoteMcpForm', () => {
  describe('create and edit modes', () => {
    it('renders default create-mode values and submits a normalized payload', () => {
      const { onSave } = renderForm();

      expect(screen.getByTestId('remote-mcp-form')).toBeInTheDocument();
      expect(screen.getByLabelText('Name')).toHaveValue('');
      expect(screen.getByLabelText('Server address')).toHaveValue('');
      expect(screen.getByLabelText('Scopes (optional)')).toHaveValue('');
      expect(screen.getByRole('switch', { name: 'Read-only tools only' })).toHaveAttribute('aria-checked', 'false');
      expect(screen.getByText(/scout can use every tool/)).toBeInTheDocument();
      expect(screen.getByRole('switch', { name: 'Wake for new activity' })).toHaveAttribute('aria-checked', 'false');
      expect(screen.queryByTestId('remote-mcp-wake-fields')).not.toBeInTheDocument();

      setField('Name', '  Linear  ');
      setField('Server address', '  https://mcp.linear.app/sse  ');
      setField('Scopes (optional)', '  read   issues:read  ');
      submitForm();

      expect(onSave).toHaveBeenCalledTimes(1);
      expect(onSave).toHaveBeenCalledWith({
        name: 'Linear',
        url: 'https://mcp.linear.app/sse',
        scopes: 'read issues:read',
        toolAccess: 'all',
        wake: {
          enabled: false,
          idleMinutes: 10,
          burstSeconds: 30,
          check: { mode: 'tool', tool: '', args: {}, field: '' },
        },
      });
    });

    it('populates edit-mode fields for tool wake checks including pretty-printed JSON args', () => {
      const initial = makeInitial({
        name: 'Tracker',
        url: 'https://tracker.example.com/mcp',
        scopes: 'read',
        toolAccess: 'read',
        wake: {
          enabled: true,
          idleMinutes: 15,
          burstSeconds: 45,
          check: { mode: 'tool', tool: 'list_unread', args: { limit: 5, unread: true }, field: 'data.count' },
        },
      });
      const { onSave } = renderForm({ initial, agentName: 'ada' });

      expect(screen.getByLabelText('Name')).toHaveValue('Tracker');
      expect(screen.getByLabelText('Server address')).toHaveValue('https://tracker.example.com/mcp');
      expect(screen.getByLabelText('Scopes (optional)')).toHaveValue('read');
      expect(screen.getByRole('switch', { name: 'Read-only tools only' })).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByText(/ada gets only the tools the service marks as read only/)).toBeInTheDocument();
      expect(screen.getByTestId('remote-mcp-wake-fields')).toBeInTheDocument();
      expect(screen.getByLabelText('Check every')).toHaveValue(15);
      expect(screen.getByLabelText('After new activity, check every')).toHaveValue(45);
      expect(screen.getByLabelText('How to check')).toHaveValue('tool');
      expect(screen.getByLabelText('Tool or event')).toHaveValue('list_unread');
      expect(screen.getByLabelText('Arguments (optional)')).toHaveValue(JSON.stringify({ limit: 5, unread: true }, null, 2));
      expect(screen.getByLabelText('Field to watch (optional)')).toHaveValue('data.count');

      submitForm();
      expect(onSave).toHaveBeenCalledWith(initial);
    });

    it('populates edit-mode fields for endpoint wake checks and supports GET, POST, and HEAD', () => {
      const initial = makeInitial({
        name: 'Status',
        url: 'https://status.example.com/mcp',
        wake: {
          enabled: true,
          idleMinutes: 5,
          burstSeconds: 20,
          check: { mode: 'endpoint', url: 'https://status.example.com/api/ping', method: 'POST', field: 'version' },
        },
      });
      const { onSave } = renderForm({ initial });

      expect(screen.getByLabelText('How to check')).toHaveValue('endpoint');
      expect(screen.getByLabelText('Address to check')).toHaveValue('https://status.example.com/api/ping');
      expect(screen.getByLabelText('Request type')).toHaveValue('POST');
      expect(screen.getByLabelText('Field to watch (optional)')).toHaveValue('version');

      setField('Request type', 'HEAD');
      setField('Field to watch (optional)', '');
      submitForm();

      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
        wake: expect.objectContaining({
          check: {
            mode: 'endpoint',
            url: 'https://status.example.com/api/ping',
            method: 'HEAD',
            field: '',
          },
        }),
      }));
    });

    it('preserves both tool and endpoint draft inputs when switching wake check modes', () => {
      const { onSave } = renderForm({
        initial: makeInitial({
          name: 'Tracker',
          url: 'https://example.com/mcp',
          wake: {
            enabled: true,
            idleMinutes: 10,
            burstSeconds: 30,
            check: { mode: 'tool', tool: 'list_events', args: {}, field: 'latestId' },
          },
        }),
      });

      setField('Arguments (optional)', '{"since": 1}');
      setField('How to check', 'endpoint');
      setField('Address to check', 'https://example.com/events');
      setField('Request type', 'POST');

      // Switch back to tool mode: tool fields are preserved
      setField('How to check', 'tool');
      expect(screen.getByLabelText('Tool or event')).toHaveValue('list_events');
      expect(screen.getByLabelText('Arguments (optional)')).toHaveValue('{"since": 1}');

      // Switch back to endpoint mode: endpoint fields are preserved
      setField('How to check', 'endpoint');
      expect(screen.getByLabelText('Address to check')).toHaveValue('https://example.com/events');
      expect(screen.getByLabelText('Request type')).toHaveValue('POST');

      submitForm();
      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
        wake: expect.objectContaining({
          check: { mode: 'endpoint', url: 'https://example.com/events', method: 'POST', field: 'latestId' },
        }),
      }));
    });

    it('toggles read-only access on and off and updates help copy', () => {
      const { onSave } = renderForm({
        initial: makeInitial({ name: 'Docs', url: 'https://docs.example.com/mcp' }),
        agentName: 'release-lead',
      });

      const toggle = screen.getByRole('switch', { name: 'Read-only tools only' });
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByText(/release-lead gets only the tools the service marks as read only/)).toBeInTheDocument();

      submitForm();
      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ toolAccess: 'read' }));
    });
  });

  describe('sign-in invalidation notice', () => {
    const signedInInitial = makeInitial({
      name: 'Tracker',
      url: 'https://example.com/mcp',
      scopes: 'read',
    });

    it('warns when signed in and URL or scopes change, but ignores whitespace-only or unrelated edits', () => {
      renderForm({ initial: signedInInitial, signedIn: true });

      expect(screen.queryByText(/Saving this ends the current sign-in/)).not.toBeInTheDocument();

      // Unrelated field change does not trigger warning
      setField('Name', 'Tracker v2');
      expect(screen.queryByText(/Saving this ends the current sign-in/)).not.toBeInTheDocument();

      // Whitespace-only padding around unchanged URL does not trigger warning
      setField('Server address', '  https://example.com/mcp  ');
      expect(screen.queryByText(/Saving this ends the current sign-in/)).not.toBeInTheDocument();

      // Actual URL change triggers warning
      setField('Server address', 'https://example.com/mcp-v2');
      expect(screen.getByText('Saving this ends the current sign-in. You’ll sign in again.')).toBeInTheDocument();

      // Reverting URL clears warning; changing scopes triggers it again
      setField('Server address', 'https://example.com/mcp');
      expect(screen.queryByText(/Saving this ends the current sign-in/)).not.toBeInTheDocument();
      setField('Scopes (optional)', 'read write');
      expect(screen.getByText('Saving this ends the current sign-in. You’ll sign in again.')).toBeInTheDocument();
    });

    it('never shows the sign-in warning when not signed in', () => {
      renderForm({ initial: signedInInitial, signedIn: false });
      setField('Server address', 'https://other.example.com/mcp');
      setField('Scopes (optional)', 'admin');
      expect(screen.queryByText(/Saving this ends the current sign-in/)).not.toBeInTheDocument();
    });
  });

  describe('validation and security edge cases', () => {
    it('rejects an empty name without calling onSave', () => {
      const { onSave } = renderForm();
      setField('Server address', 'https://example.com/mcp');
      submitForm();
      expect(screen.getByRole('alert')).toHaveTextContent('Enter a name.');
      expect(onSave).not.toHaveBeenCalled();
    });

    it.each([
      ['not a url', 'not-a-url', "Server address isn't a web address."],
      ['http scheme', 'http://example.com/mcp', 'Server address must start with https://.'],
      ['javascript scheme', 'javascript:alert(1)', 'Server address must start with https://.'],
      ['file scheme', 'file:///etc/passwd', 'Server address must start with https://.'],
      ['embedded credentials', 'https://user:secret@example.com/mcp', "Server address can't hold a user name or password."],
      ['URL fragment', 'https://example.com/mcp#section', "Server address can't have a # part."],
    ])('rejects insecure or malformed server URL (%s)', (_label, url, expectedError) => {
      const { onSave } = renderForm({ initial: makeInitial({ name: 'Service' }) });
      setField('Server address', url);
      submitForm();
      expect(screen.getByRole('alert')).toHaveTextContent(expectedError);
      expect(onSave).not.toHaveBeenCalled();
    });

    it('rejects invalid OAuth scope characters', () => {
      const { onSave } = renderForm({
        initial: makeInitial({ name: 'Service', url: 'https://example.com/mcp' }),
      });
      setField('Scopes (optional)', 'read "write"');
      submitForm();
      expect(screen.getByRole('alert')).toHaveTextContent('Scopes must be words separated by spaces.');
      expect(onSave).not.toHaveBeenCalled();
    });

    it.each([
      ['empty idle interval', 'Check every', '', 'The usual interval must be a whole number from 1 to 60 minutes.'],
      ['idle interval below min', 'Check every', '0', 'The usual interval must be a whole number from 1 to 60 minutes.'],
      ['idle interval above max', 'Check every', '61', 'The usual interval must be a whole number from 1 to 60 minutes.'],
      ['fractional idle interval', 'Check every', '2.5', 'The usual interval must be a whole number from 1 to 60 minutes.'],
      ['burst interval below min', 'After new activity, check every', '14', 'The busy interval must be a whole number from 15 to 60 seconds.'],
      ['burst interval above max', 'After new activity, check every', '61', 'The busy interval must be a whole number from 15 to 60 seconds.'],
    ])('validates wake polling intervals (%s)', (_label, fieldLabel, value, expectedError) => {
      const { onSave } = renderForm({
        initial: makeInitial({
          name: 'Service',
          url: 'https://example.com/mcp',
          wake: { enabled: true, idleMinutes: 10, burstSeconds: 30, check: { mode: 'tool', tool: '', args: {}, field: '' } },
        }),
      });
      setField(fieldLabel, value);
      fireEvent.submit(screen.getByTestId('remote-mcp-form'));
      expect(screen.getByRole('alert')).toHaveTextContent(expectedError);
      expect(onSave).not.toHaveBeenCalled();
    });

    it('rejects invalid JSON or non-object JSON in tool arguments', () => {
      const { onSave } = renderForm({
        initial: makeInitial({
          name: 'Service',
          url: 'https://example.com/mcp',
          wake: { enabled: true, idleMinutes: 10, burstSeconds: 30, check: { mode: 'tool', tool: 'check', args: {}, field: '' } },
        }),
      });

      setField('Arguments (optional)', '{bad json');
      submitForm();
      expect(screen.getByRole('alert')).toHaveTextContent('Arguments must be valid JSON.');
      expect(onSave).not.toHaveBeenCalled();

      setField('Arguments (optional)', '[1, 2, 3]');
      submitForm();
      expect(screen.getByRole('alert')).toHaveTextContent('Arguments must be a JSON object');
      expect(onSave).not.toHaveBeenCalled();
    });

    it('rejects cross-origin endpoint check URLs and HEAD requests with a watched field', () => {
      const { onSave } = renderForm({
        initial: makeInitial({
          name: 'Service',
          url: 'https://example.com/mcp',
          wake: {
            enabled: true,
            idleMinutes: 10,
            burstSeconds: 30,
            check: { mode: 'endpoint', url: 'https://evil.example.com/poll', method: 'GET', field: '' },
          },
        }),
      });

      submitForm();
      expect(screen.getByRole('alert')).toHaveTextContent('must be on the same site as the server address');
      expect(onSave).not.toHaveBeenCalled();

      setField('Address to check', 'https://example.com/poll');
      setField('Request type', 'HEAD');
      setField('Field to watch (optional)', 'count');
      submitForm();
      expect(screen.getByRole('alert')).toHaveTextContent('HEAD has no answer to read a field from');
      expect(onSave).not.toHaveBeenCalled();
    });

    it('allows saving an empty endpoint check URL while wake polling is disabled', () => {
      const { onSave } = renderForm({
        initial: makeInitial({
          name: 'Service',
          url: 'https://example.com/mcp',
          wake: {
            enabled: false,
            idleMinutes: 10,
            burstSeconds: 30,
            check: { mode: 'endpoint', url: '', method: 'GET', field: '' },
          },
        }),
      });

      submitForm();
      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
        wake: expect.objectContaining({
          enabled: false,
          check: { mode: 'endpoint', url: '', method: 'GET', field: '' },
        }),
      }));
    });

    it('rejects malformed Field to watch dot paths and clears validation errors on edit', () => {
      const { onSave } = renderForm({
        initial: makeInitial({
          name: 'Service',
          url: 'https://example.com/mcp',
          wake: { enabled: true, idleMinutes: 10, burstSeconds: 30, check: { mode: 'tool', tool: '', args: {}, field: '' } },
        }),
      });

      setField('Field to watch (optional)', 'items..id');
      submitForm();
      expect(screen.getByRole('alert')).toHaveTextContent('Field to watch must be names joined by dots');
      expect(onSave).not.toHaveBeenCalled();

      // Any field edit clears the local validation alert
      setField('Field to watch (optional)', 'items.0.id');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      submitForm();
      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
        wake: expect.objectContaining({
          check: expect.objectContaining({ field: 'items.0.id' }),
        }),
      }));
    });
  });

  describe('saving, error, and cancel states', () => {
    it('displays external saveError and lets local validation problem take precedence until cleared', () => {
      renderForm({
        initial: makeInitial({ name: '', url: 'https://example.com/mcp' }),
        saveError: 'Server limit reached.',
      });

      expect(screen.getByRole('alert')).toHaveTextContent('Server limit reached.');

      submitForm();
      expect(screen.getByRole('alert')).toHaveTextContent('Enter a name.');

      setField('Name', 'Valid');
      expect(screen.getByRole('alert')).toHaveTextContent('Server limit reached.');
    });

    it('disables Cancel and Save while saving is true', () => {
      const { onSave, onCancel } = renderForm({
        initial: makeInitial({ name: 'Service', url: 'https://example.com/mcp' }),
        saving: true,
      });

      const cancel = screen.getByRole('button', { name: 'Cancel' });
      const save = screen.getByRole('button', { name: 'Save' });
      expect(cancel).toBeDisabled();
      expect(save).toBeDisabled();

      fireEvent.click(cancel);
      fireEvent.click(save);
      expect(onCancel).not.toHaveBeenCalled();
      expect(onSave).not.toHaveBeenCalled();
    });

    it('calls onCancel without saving when Cancel is clicked', () => {
      const { onSave, onCancel } = renderForm({
        initial: makeInitial({ name: 'Service', url: 'https://example.com/mcp' }),
      });

      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onSave).not.toHaveBeenCalled();
    });
  });
});
