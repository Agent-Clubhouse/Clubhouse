import { SETTINGS_CAPABILITY_INVENTORY } from '../../../shared/settings-capability-inventory';
import { REMOTE_PARITY_INVENTORY, type ParityEntry } from '../../../shared/remote-parity-inventory';

type ReviewedControl = (typeof SETTINGS_CAPABILITY_INVENTORY.fieldReviews)[number]['controls'][number];
type SpecializedControl = (typeof SETTINGS_CAPABILITY_INVENTORY.specializedControls)[number];
type InventorySurface = (typeof SETTINGS_CAPABILITY_INVENTORY.surfaces)[number];

const CONTROL_MAP = new Map<string, ReviewedControl | SpecializedControl>();
for (const review of SETTINGS_CAPABILITY_INVENTORY.fieldReviews) {
  for (const control of review.controls) {
    CONTROL_MAP.set(control.id, control);
  }
}
for (const control of SETTINGS_CAPABILITY_INVENTORY.specializedControls) {
  CONTROL_MAP.set(control.id, control);
}

const SURFACE_MAP = new Map<string, InventorySurface>(
  SETTINGS_CAPABILITY_INVENTORY.surfaces.map((surface) => [surface.id, surface]),
);

/**
 * Turn an inventory entry's remote capability text into plain user-facing prose.
 * Strips technical route/file/issue references, em dashes, and "X: Y" colon reveals.
 */
function plainCopyFromRemoteNote(raw: string, hostName: string): string {
  const lower = raw.toLowerCase();

  if (lower.includes('renderer localstorage')) {
    return `Stored only in this window on ${hostName}, so it can only be changed on that computer.`;
  }
  if (lower.includes('no remote write') && (lower.includes('paired-host read') || lower.includes('private get'))) {
    return `Read only from ${hostName}. Changing this setting remotely is not available yet.`;
  }
  if (lower.includes('no rule mutation') || lower.includes('no rule field')) {
    return `Read only from ${hostName}. Adding, editing, or removing provider preference rules remotely is not available yet.`;
  }
  if (lower.includes('no remote read or write') || lower.includes('no paired-host route reads or writes') || lower.includes('no paired-host route reads or changes')) {
    return `Not available remotely yet. Change this setting directly on ${hostName}.`;
  }
  if (lower.includes('local projects only')) {
    return `Not available remotely yet. Manage deleted helpers directly on ${hostName}.`;
  }
  if (lower.includes('theme broadcast')) {
    return `Themes can only be changed directly on ${hostName}.`;
  }
  if (lower.includes('not exposed') || lower.includes('not added') || lower.startsWith('none')) {
    return `Not available remotely yet. View or change this directly on ${hostName}.`;
  }
  if (lower.includes('own settings') || lower.includes('no phone command')) {
    return `Managed from each computer's own Settings rather than remotely.`;
  }

  // Fallback: sanitize the raw inventory string into plain prose without em dashes or colons.
  return sanitizeInventoryText(raw, hostName);
}

function sanitizeInventoryText(raw: string, hostName: string): string {
  const cleaned = raw
    .replace(/\s*\([^)]*#\d+[^)]*\)/g, '')
    .replace(/\s*Tracked in #\d+\.?/gi, '')
    .replace(/\s*\(remote-parity-inventory\.ts[^)]*\)/g, '')
    .replace(/^(?:Partial|Not exposed|None|Host-only)\s*:\s*/i, '')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/([A-Za-z0-9])\s*:\s+/g, '$1, ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) {
    return `Not available remotely yet. Change this directly on ${hostName}.`;
  }
  const sentence = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  return sentence.endsWith('.') ? sentence : `${sentence}.`;
}

/**
 * Look up a reviewed or specialized control in SETTINGS_CAPABILITY_INVENTORY and
 * return a plain-language explanation of why it is read-only or unavailable remotely.
 */
export function remoteControlReason(controlId: string, hostName: string): string {
  const entry = CONTROL_MAP.get(controlId);
  if (!entry) {
    throw new Error(`Unknown settings capability inventory control: ${controlId}`);
  }
  return plainCopyFromRemoteNote(entry.support.remote, hostName);
}

/**
 * Look up an IPC channel in REMOTE_PARITY_INVENTORY and return a plain-language
 * explanation of why the action is not available remotely yet.
 */
export function remoteChannelReason(channel: string, hostName: string): string {
  const entry: ParityEntry | undefined = REMOTE_PARITY_INVENTORY[channel];
  if (!entry) {
    throw new Error(`Unknown remote parity inventory channel: ${channel}`);
  }
  if (entry.kind === 'host-only') {
    return `Only available directly on ${hostName}. ${sanitizeInventoryText(entry.reason, hostName)}`;
  }
  return sanitizeInventoryText(entry.reason, hostName);
}

/**
 * Look up a surface in SETTINGS_CAPABILITY_INVENTORY and return a plain-language
 * explanation when the surface does not yet support remote editing.
 */
export function remoteSurfaceReason(surfaceId: string, hostName: string): string {
  const surface = SURFACE_MAP.get(surfaceId);
  if (!surface) {
    throw new Error(`Unknown settings capability inventory surface: ${surfaceId}`);
  }
  if (surface.disposition === 'pending-field-review') {
    return `Not available for remote editing yet. Change ${surface.label.toLowerCase()} settings directly on ${hostName}.`;
  }
  return `Change these settings directly on ${hostName}.`;
}
