/**
 * What a paired computer's settings pages say about a control they can't offer.
 * The reviewed inventories in test/inventories/ record why each one is unavailable.
 * remoteCapabilityReasons.test.ts checks that every key is in them, but not that a
 * control's sentence still fits its note there: change both together.
 */
type Reason = (hostName: string) => string;

const windowOnly: Reason = (hostName) => `Stored only in this window on ${hostName}, so it can only be changed on that computer.`;
const readOnly: Reason = (hostName) => `Read only from ${hostName}. Changing this setting remotely is not available yet.`;
const changeThere: Reason = (hostName) => `Not available remotely yet. Change this setting directly on ${hostName}.`;
const viewOrChangeThere: Reason = (hostName) => `Not available remotely yet. View or change this directly on ${hostName}.`;
const hostLibrary: Reason = (hostName) => `Only available directly on ${hostName}. Its Dispatcher can also change library parts, templates and agents there if you ask it to.`;

const CONTROL_REASONS = {
  'app.about.cli-install': viewOrChangeThere,
  'app.dispatcher.open-card': viewOrChangeThere,
  'app.display.idle-projects': windowOnly,
  'app.display.sidebar-order': windowOnly,
  'app.editor.custom-command': readOnly,
  'app.editor.html-preview-choices': changeThere,
  'app.editor.preset': readOnly,
  'app.helpers.orphaned-helpers': (hostName) => `Not available remotely yet. Manage deleted helpers directly on ${hostName}.`,
  'app.keyboard-shortcuts.app-binding': windowOnly,
  'app.keyboard-shortcuts.clipboard-compat': readOnly,
  'app.logging.log-folder': changeThere,
  'app.managed-switch.select': viewOrChangeThere,
  'app.orchestrators.chat-idle-timeout': readOnly,
  'app.smart-selection.provider-rules': (hostName) => `Read only from ${hostName}. Adding, editing, or removing routing rules remotely is not available yet.`,
  'app.updates.download-manually': viewOrChangeThere,
  'app.updates.last-checked': viewOrChangeThere,
  'app.whats-new.version-history': viewOrChangeThere,
} satisfies Record<string, Reason>;

/** Keyed by the IPC channel of the action. */
const CHANNEL_REASONS = {
  'managed:delete-part': hostLibrary,
  'managed:delete-template': hostLibrary,
  'managed:update-part': () => 'You can do this from the settings of an agent that uses the part. Its Dispatcher can also do it if you ask it to.',
} satisfies Record<string, Reason>;

/** Whole pages, by the name their sentence uses. */
const SURFACE_NAMES = {
  'app.annex': 'annex network',
  'app.group-projects': 'group projects',
  'app.notifications': 'notifications & alerts',
  'app.plugins': 'plugins',
  'project.notifications': 'notifications & alerts',
  'project.orchestrators': 'agents & clis',
  'project.plugins': 'plugins',
};

export function remoteControlReason(controlId: keyof typeof CONTROL_REASONS, hostName: string): string {
  return CONTROL_REASONS[controlId](hostName);
}

export function remoteChannelReason(channel: keyof typeof CHANNEL_REASONS, hostName: string): string {
  return CHANNEL_REASONS[channel](hostName);
}

export function remoteSurfaceReason(surfaceId: keyof typeof SURFACE_NAMES, hostName: string): string {
  return `Not available for remote editing yet. Change ${SURFACE_NAMES[surfaceId]} settings directly on ${hostName}.`;
}
