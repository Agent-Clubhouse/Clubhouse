import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { buildTelemetryAcknowledgements, TelemetryConfirmDialog } from './TelemetryConfirmDialog';

describe('the shared local and selected-computer telemetry confirmation', () => {
  it.each([undefined, 'Computer A'])('shows the complete consent and weak-storage copy on %s', (computerName) => {
    const onConfirm = vi.fn();
    render(<TelemetryConfirmDialog computerName={computerName} confirm={{ needs: ['consent', 'destination', 'weak_storage'], host: 'localhost:4318', hosts: ['localhost:4318', 'collector.example'], followHost: 'collector.example' }} onCancel={() => {}} onConfirm={onConfirm} />);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent("Clubhouse can't see or control what these services do with it.");
    expect(dialog).toHaveTextContent('localhost:4318 (a collector on this computer)');
    expect(dialog).toHaveTextContent('This system has no keyring, so the secret will be stored with weak protection. Other programs running as your user could read it.');
    expect(dialog).toHaveTextContent('Prompts, tasks, instructions and agent messages');
    if (computerName) expect(dialog).toHaveTextContent('This telemetry choice applies to Computer A.');
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onConfirm).toHaveBeenCalledWith({ consent: true, host: 'localhost:4318', followHost: 'collector.example', weakStorage: true });
  });

  it('uses destination-only copy and acknowledges only the destination, without inventing consent', () => {
    const onConfirm = vi.fn();
    render(<TelemetryConfirmDialog computerName="Computer A" confirm={{ needs: ['destination'], host: 'collector.example' }} onCancel={() => {}} onConfirm={onConfirm} />);
    expect(screen.getByRole('dialog')).toHaveTextContent("Telemetry will be sent to collector.example. Clubhouse can't see or control what this service does with it.");
    expect(screen.queryByTestId('telemetry-confirm-hosts')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onConfirm).toHaveBeenCalledWith({ host: 'collector.example' });
  });

  it('does not acknowledge consent or a recipient in the weak-storage-only step', () => {
    expect(buildTelemetryAcknowledgements({ needs: ['weak_storage'], host: 'collector.example' })).toEqual({ weakStorage: true });
    expect(buildTelemetryAcknowledgements({ needs: ['destination'], host: 'collector.example', followHost: 'feedback.example' })).toEqual({ host: 'collector.example', followHost: 'feedback.example' });
  });

  it('keeps the loopback destination-only annotation', () => {
    render(<TelemetryConfirmDialog confirm={{ needs: ['destination'], host: 'localhost:4318' }} onCancel={() => {}} onConfirm={() => {}} />);
    expect(screen.getByRole('dialog')).toHaveTextContent('Telemetry will be sent to a collector on this computer (localhost:4318).');
  });
});
