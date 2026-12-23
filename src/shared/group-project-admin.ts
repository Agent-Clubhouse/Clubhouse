/**
 * Group-project admin role.
 *
 * A group project has zero or more *admins* (project leads) recorded as agent
 * ids in `project.metadata.admins`. The standard pattern is a single project
 * manager, but multiple admins are allowed.
 *
 * Since #3360 the list is only migrated: each admin gets the lead and admin
 * grants on the group project once (group-project-roles.ts), and the list
 * gates nothing. Per-wire `disabledTools` still restrict anyone.
 */

/** Read the admin agent-id list from a group project's metadata. */
export function getProjectAdmins(metadata?: Record<string, unknown>): string[] {
  const admins = metadata?.admins;
  if (!Array.isArray(admins)) return [];
  return admins.filter((a): a is string => typeof a === 'string');
}

