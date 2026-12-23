import { describe, expect, it } from 'vitest';
import { REMOTE_PARITY_INVENTORY } from '../../../../test/inventories/remote-parity-inventory';
import { SETTINGS_CAPABILITY_INVENTORY } from '../../../../test/inventories/settings-capability-inventory';
import { remoteChannelReason, remoteControlReason, remoteSurfaceReason } from './remoteCapabilityReasons';

type ControlId = Parameters<typeof remoteControlReason>[0];
type Channel = Parameters<typeof remoteChannelReason>[0];
type SurfaceId = Parameters<typeof remoteSurfaceReason>[0];

const CONTROLS: Record<ControlId, string> = {
  'app.about.cli-install': 'Not available remotely yet. View or change this directly on Mac Mini.',
  'app.dispatcher.open-card': 'Not available remotely yet. View or change this directly on Mac Mini.',
  'app.display.idle-projects': 'Stored only in this window on Mac Mini, so it can only be changed on that computer.',
  'app.display.sidebar-order': 'Stored only in this window on Mac Mini, so it can only be changed on that computer.',
  'app.editor.custom-command': 'Read only from Mac Mini. Changing this setting remotely is not available yet.',
  'app.editor.html-preview-choices': 'Not available remotely yet. Change this setting directly on Mac Mini.',
  'app.editor.preset': 'Read only from Mac Mini. Changing this setting remotely is not available yet.',
  'app.helpers.orphaned-helpers': 'Not available remotely yet. Manage deleted helpers directly on Mac Mini.',
  'app.keyboard-shortcuts.app-binding': 'Stored only in this window on Mac Mini, so it can only be changed on that computer.',
  'app.keyboard-shortcuts.clipboard-compat': 'Read only from Mac Mini. Changing this setting remotely is not available yet.',
  'app.logging.log-folder': 'Not available remotely yet. Change this setting directly on Mac Mini.',
  'app.managed-switch.select': 'Not available remotely yet. View or change this directly on Mac Mini.',
  'app.orchestrators.chat-idle-timeout': 'Read only from Mac Mini. Changing this setting remotely is not available yet.',
  'app.smart-selection.provider-rules': 'Read only from Mac Mini. Adding, editing, or removing routing rules remotely is not available yet.',
  'app.updates.download-manually': 'Not available remotely yet. View or change this directly on Mac Mini.',
  'app.updates.last-checked': 'Not available remotely yet. View or change this directly on Mac Mini.',
  'app.whats-new.version-history': 'Not available remotely yet. View or change this directly on Mac Mini.',
};

const CHANNELS: Record<Channel, string> = {
  'managed:delete-part': 'Only available directly on Mac Mini. Its Dispatcher can also change library parts, templates and agents there if you ask it to.',
  'managed:delete-template': 'Only available directly on Mac Mini. Its Dispatcher can also change library parts, templates and agents there if you ask it to.',
  'managed:update-part': 'You can do this from the settings of an agent that uses the part. Its Dispatcher can also do it if you ask it to.',
};

const SURFACES: Record<SurfaceId, string> = {
  'app.annex': 'Not available for remote editing yet. Change annex network settings directly on Mac Mini.',
  'app.group-projects': 'Not available for remote editing yet. Change group projects settings directly on Mac Mini.',
  'app.notifications': 'Not available for remote editing yet. Change notifications & alerts settings directly on Mac Mini.',
  'app.plugins': 'Not available for remote editing yet. Change plugins settings directly on Mac Mini.',
  'project.notifications': 'Not available for remote editing yet. Change notifications & alerts settings directly on Mac Mini.',
  'project.orchestrators': 'Not available for remote editing yet. Change agents & clis settings directly on Mac Mini.',
  'project.plugins': 'Not available for remote editing yet. Change plugins settings directly on Mac Mini.',
};

const controlIds = Object.keys(CONTROLS) as ControlId[];
const channels = Object.keys(CHANNELS) as Channel[];
const surfaceIds = Object.keys(SURFACES) as SurfaceId[];

describe('remote capability reasons', () => {
  it('says exactly this for each control, action and page', () => {
    for (const id of controlIds) expect(remoteControlReason(id, 'Mac Mini'), id).toBe(CONTROLS[id]);
    for (const channel of channels) expect(remoteChannelReason(channel, 'Mac Mini'), channel).toBe(CHANNELS[channel]);
    for (const id of surfaceIds) expect(remoteSurfaceReason(id, 'Mac Mini'), id).toBe(SURFACES[id]);
  });

  it('explains only controls the settings inventory has reviewed', () => {
    const reviewed: string[] = [
      ...SETTINGS_CAPABILITY_INVENTORY.fieldReviews.flatMap((review) => review.controls.map((control) => control.id)),
      ...SETTINGS_CAPABILITY_INVENTORY.specializedControls.map((control) => control.id),
    ];
    expect(controlIds.filter((id) => !reviewed.includes(id))).toEqual([]);
  });

  it('gives the reason the parity inventory records for an action', () => {
    for (const channel of channels) {
      const entry = REMOTE_PARITY_INVENTORY[channel];
      const lead = entry.kind === 'host-only' ? 'Only available directly on Mac Mini. ' : '';
      expect(CHANNELS[channel], channel).toBe(`${lead}${entry.reason}`);
    }
  });

  it('calls a page unavailable only while its field review is pending, by its inventory label', () => {
    for (const id of surfaceIds) {
      const surface = SETTINGS_CAPABILITY_INVENTORY.surfaces.find((row) => row.id === id);
      expect(surface?.disposition, id).toBe('pending-field-review');
      expect(SURFACES[id], id).toContain(`Change ${surface?.label.toLowerCase()} settings`);
    }
  });
});
