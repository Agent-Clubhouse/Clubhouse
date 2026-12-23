/**
 * Host handlers for group-project remote parity (#4677).
 *
 * Delegates to the same host services and validation rules as local IPC
 * handlers in src/main/ipc/group-project-handlers.ts while loading services
 * lazily via dynamic import, bounding list/response sizes, redacting secrets,
 * and sanitizing embedded host paths. Reads never rewrite saved group data.
 */
import { deliverWithRuntime } from './deliver-with-runtime';
import { sanitizeEmbeddedPaths as sanitizeText } from './annex-config-format';
import type { GroupProjectRosterView } from '../../shared/group-project-roster';
import {
  GROUP_CREATE_REQUEST_MISSING_MESSAGE,
  type AutoJoinPreview,
  type GroupProject,
  type GroupProjectCoverage,
  type GroupProjectCreateHost,
  type GroupProjectCreateOptions,
  type GroupProjectMembershipOptions,
  type GroupProjectMembershipView,
  type GroupProjectOperations,
  type GroupProjectRolesView,
  type GroupProjectScope,
  type GroupProjectScopeOptions,
  type RemoteCreateOutcome,
} from '../../shared/group-project-types';
import type { PasteSubmitTiming } from '../orchestrators';
import type { WriteAuthor } from '../../shared/group-project-network';
import type { GroupWriteScope } from './group-project-write-authority';
import type { RemoteCreateCommitGuard } from './group-project-remote-create';
import { GroupProjectError } from './group-project-errors';
import {
  GROUP_PARITY_MAX_LIST_LIMIT,
  GROUP_PARITY_MAX_MESSAGE_BYTES,
  GROUP_PARITY_MAX_RESPONSE_BYTES,
  isGroupParityOwnGrant,
  isGroupParityOwnGrantMode,
  isValidGroupAutomaticMembershipInput,
  isValidGroupConfirmLeavingInput,
  isValidGroupCreateHostTarget,
  isValidGroupCreateName,
  isValidGroupCreateOptionsInput,
  isValidGroupCreateRequestId,
  isValidGroupMemberAddress,
  isValidGroupMembershipOptionsInput,
  isValidGroupParityId,
  isValidGroupScopeInput,
  type GroupParityOwnGrant,
  type GroupParityOwnGrantMode,
} from '../../shared/remote-group-parity';
import { isForbiddenAnnexDeviceNameCode, sanitizeAnnexDeviceName } from '../../shared/annex-device-name';
import { answerWith, changing, refuse, whileAuthorized, type ParityAccess } from './annex-parity-access';
import { bodyFields, cappedOk, countFrom, emptyBody, idFrom, invalidBody, invalidQuery, pageFrom, pageOf, queryValues } from './annex-parity-input';
import type { ParityReply } from './annex-parity-routes';

export type GroupParityReply = ParityReply;

export type GroupParityRuntimeHandle = import('./deliver-to-agent').DeliveryRuntime;

const DEFAULT_PASTE_SUBMIT_TIMING: PasteSubmitTiming = {
  initialDelayMs: 350,
  retryDelayMs: 300,
  finalCheckDelayMs: 250,
  chunkSize: 512,
  chunkDelayMs: 30,
};

export interface AnnexGroupParityDeps {
  listGroups: () => Promise<GroupProject[]>;
  getGroup: (id: string) => Promise<GroupProject | null>;
  getRegistryGroup: (id: string) => Promise<GroupProject | null>;
  touchRegistry: () => Promise<void>;
  scopeOptions: () => Promise<GroupProjectScopeOptions>;
  operations: (id: string) => Promise<GroupProjectOperations>;
  estimateTrim: (id: string, maxPerTopic: number, maxTotal: number) => Promise<number>;
  describeMembership: (id: string) => Promise<GroupProjectMembershipView>;
  previewAutoJoin: (scope: GroupProjectScope, options?: GroupProjectMembershipOptions) => Promise<AutoJoinPreview>;
  listCoverage: (groupProjectId?: string) => Promise<GroupProjectCoverage[]>;
  describeRoster: (id: string) => Promise<GroupProjectRosterView>;
  dismissRefusals: (id: string) => Promise<void>;
  setRetention: (id: string, maxPerTopic: number, maxTotal: number, options?: { withinExclusive?: boolean }) => Promise<number>;
  answerAutoJoinOffer: (id: string, accept: boolean, options?: { withinExclusive?: boolean; skipReconcile?: boolean }) => Promise<GroupProjectMembershipView>;
  addMember: (id: string, agentId: string, options?: { withinExclusive?: boolean; skipReconcile?: boolean }) => Promise<GroupProjectMembershipView>;
  excludeMember: (id: string, agentId: string, options?: { withinExclusive?: boolean; skipReconcile?: boolean }) => Promise<GroupProjectMembershipView>;
  confirmUnlinkedMembers: (id: string, confirmLeaving: string[], options?: { withinExclusive?: boolean; skipReconcile?: boolean }) => Promise<GroupProjectMembershipView>;
  setAutomaticMembership: (id: string, options: GroupProjectMembershipOptions, runOptions?: { withinExclusive?: boolean; skipReconcile?: boolean }) => Promise<GroupProjectMembershipView>;
  listCreateHosts: () => Promise<GroupProjectCreateHost[]>;
  createOnHost: (
    host: string,
    name: string,
    options: GroupProjectCreateOptions | undefined,
    retryOf: string | undefined,
    commitGuard: RemoteCreateCommitGuard,
  ) => Promise<RemoteCreateOutcome>;
  reconcileMembership: () => Promise<void>;
  setOwnGrant: (id: string, grant: GroupParityOwnGrant, mode: GroupParityOwnGrantMode, options: { author: WriteAuthor; withinExclusive?: boolean }) => Promise<void>;
  describeRoles: (id: string) => Promise<GroupProjectRolesView>;
  getAgentRegistration: (agentId: string) => Promise<{ orchestrator: string; runtime: string } | null>;
  getAgentRuntime: (agentId: string) => Promise<GroupParityRuntimeHandle | null>;
  getPasteSubmitTiming: (orchestrator: string) => Promise<PasteSubmitTiming | undefined>;
  injectPtyText: (agentId: string, message: string, timing: PasteSubmitTiming, beforeInput?: () => void) => Promise<void>;
  exclusive: <T>(id: string, fn: () => Promise<T>) => Promise<T>;
  withGroupWriteScope: <T>(scope: GroupWriteScope, run: () => Promise<T>) => Promise<T>;
  maxResponseBytes?: number;
}

function getDefaultDeps(): AnnexGroupParityDeps {
  return {
    listGroups: async () => (await import('./group-project-host')).groupProjectHost.list(),
    getGroup: async (id) => (await import('./group-project-host')).groupProjectHost.get(id),
    getRegistryGroup: async (id) => (await import('./group-project-registry')).groupProjectRegistry.get(id),
    touchRegistry: async () => { (await import('./group-project-registry')).groupProjectRegistry.touch(); },
    scopeOptions: async () => (await import('./group-project-host')).groupProjectHost.scopeOptions(),
    operations: async (id) => (await import('./group-project-host')).groupProjectHost.operations(id),
    estimateTrim: async (id, maxPerTopic, maxTotal) => (await import('./group-project-host')).groupProjectHost.estimateTrim(id, maxPerTopic, maxTotal),
    describeMembership: async (id) => (await import('./group-project-membership')).describeMembership(id),
    previewAutoJoin: async (scope, options) => {
      const mod = await import('./group-project-membership');
      return options !== undefined ? mod.previewAutoJoin(scope, options) : mod.previewAutoJoin(scope);
    },
    listCoverage: async (groupProjectId) => {
      const mod = await import('./group-project-coverage');
      return groupProjectId !== undefined ? mod.listCoverage(groupProjectId) : mod.listCoverage();
    },
    describeRoster: async (id) => (await import('./group-project-roster')).groupProjectRoster.describe(id),
    dismissRefusals: async (id) => (await import('./group-project-host')).groupProjectHost.dismissRefusals(id),
    setRetention: async (id, maxPerTopic, maxTotal, options) => {
      const host = (await import('./group-project-host')).groupProjectHost;
      return options !== undefined ? host.setRetention(id, maxPerTopic, maxTotal, options) : host.setRetention(id, maxPerTopic, maxTotal);
    },
    answerAutoJoinOffer: async (id, accept, options) => {
      const mod = await import('./group-project-membership');
      return options !== undefined ? mod.answerAutoJoinOffer(id, accept, options) : mod.answerAutoJoinOffer(id, accept);
    },
    addMember: async (id, agentId, options) => {
      const mod = await import('./group-project-membership');
      return options !== undefined ? mod.addMember(id, agentId, options) : mod.addMember(id, agentId);
    },
    excludeMember: async (id, agentId, options) => {
      const mod = await import('./group-project-membership');
      return options !== undefined ? mod.excludeMember(id, agentId, options) : mod.excludeMember(id, agentId);
    },
    confirmUnlinkedMembers: async (id, confirmLeaving, options) => {
      const mod = await import('./group-project-membership');
      return options !== undefined ? mod.confirmUnlinkedMembers(id, confirmLeaving, options) : mod.confirmUnlinkedMembers(id, confirmLeaving);
    },
    setAutomaticMembership: async (id, options, runOptions) => {
      const mod = await import('./group-project-membership');
      return runOptions !== undefined ? mod.setAutomaticMembership(id, options, runOptions) : mod.setAutomaticMembership(id, options);
    },
    listCreateHosts: async () => (await import('./group-project-remote-create')).groupProjectRemoteCreate.listHosts(),
    createOnHost: async (host, name, options, retryOf, commitGuard) => (
      await import('./group-project-remote-create')
    ).groupProjectRemoteCreate.createOn(host, name, options, retryOf, { kind: 'person' }, commitGuard),
    reconcileMembership: async () => (await import('./group-project-membership')).reconcileAutoJoinMembership(),
    setOwnGrant: async (id, grant, mode, options) => {
      await (await import('./group-project-roles')).setOwnGrant(id, grant, mode, options);
    },
    describeRoles: async (id) => (await import('./group-project-roles')).describeGroupProjectRoles(id),
    getAgentRegistration: async (agentId) => {
      const reg = (await import('./agent-registry')).agentRegistry.get(agentId);
      return reg ? { orchestrator: reg.orchestrator, runtime: reg.runtime } : null;
    },
    getAgentRuntime: async (agentId) => (await import('./agent-runtime')).getAgentRuntime(agentId) ?? null,
    getPasteSubmitTiming: async (orchestrator) => (await import('../orchestrators')).getProvider(orchestrator)?.getPasteSubmitTiming(),
    injectPtyText: async (agentId, message, timing, beforeInput) => {
      const mod = await import('./agent-runtime/pty-input');
      return beforeInput ? mod.injectPtyText(agentId, message, timing, beforeInput) : mod.injectPtyText(agentId, message, timing);
    },
    exclusive: async (id, fn) => (await import('./group-project-host')).groupProjectHost.exclusive(id, () => fn()),
    withGroupWriteScope: async (scope, run) => (await import('./group-project-write-authority')).withGroupWriteScope(scope, run),
  };
}

const OUTCOME_UNKNOWN: ParityReply = { status: 409, body: { error: 'group_write_outcome_unknown', committed: true }, committed: true };

function stripForbiddenNameChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isForbiddenAnnexDeviceNameCode(code)) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i] + text[i + 1];
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += text[i];
  }
  return out;
}

function sanitizeMemberName(name: string): string {
  return sanitizeAnnexDeviceName(sanitizeText(name));
}

function sanitizeDeviceName(name: string, fallback = ''): string {
  return sanitizeAnnexDeviceName(sanitizeText(name)) || fallback;
}

function sanitizeReasonText(reason: string): string {
  return stripForbiddenNameChars(sanitizeText(reason));
}

function sanitizeGroupProject(gp: GroupProject): GroupProject {
  // Preserve user-authored name, description and instructions verbatim so remote read -> edit -> save
  // never corrupts instructions; sanitize only host-derived fields (hostName and refusal reasons).
  return {
    ...gp,
    ...(gp.hostName !== undefined && { hostName: sanitizeDeviceName(gp.hostName) }),
    ...(gp.network && {
      network: {
        ...gp.network,
        refusals: gp.network.refusals.map((r) => ({ ...r, reason: sanitizeReasonText(r.reason) })),
      },
    }),
  };
}

function sanitizeOperations(ops: GroupProjectOperations): GroupProjectOperations {
  return {
    ...ops,
    operations: ops.operations.map((op) => ({
      ...op,
      outcome: 'reason' in op.outcome ? { ...op.outcome, reason: sanitizeReasonText(op.outcome.reason) } : op.outcome,
    })),
  };
}

function sanitizeResolvedMember<T extends { name: string; projectName?: string }>(member: T): T {
  return {
    ...member,
    name: sanitizeMemberName(member.name),
    ...(member.projectName !== undefined && { projectName: sanitizeReasonText(member.projectName) }),
  };
}

function sanitizeMembership(view: GroupProjectMembershipView): GroupProjectMembershipView {
  return {
    ...view,
    ...(view.deferred !== undefined && { deferred: sanitizeReasonText(view.deferred) }),
    ...(view.automaticMembership && {
      automaticMembership: {
        ...view.automaticMembership,
        projectName: sanitizeMemberName(view.automaticMembership.projectName),
      },
    }),
    members: view.members.map(sanitizeResolvedMember),
    excluded: view.excluded.map((e) => ({ ...e, name: sanitizeMemberName(e.name) })),
    ...(view.coverageLeaving && {
      coverageLeaving: view.coverageLeaving.map(sanitizeResolvedMember),
    }),
    ...(view.autoJoinOffer && {
      autoJoinOffer: {
        ...view.autoJoinOffer,
        wouldJoin: view.autoJoinOffer.wouldJoin.map(sanitizeResolvedMember),
      },
    }),
  };
}

function sanitizeAutoJoinPreview(preview: AutoJoinPreview): AutoJoinPreview {
  return {
    ...preview,
    wouldJoin: preview.wouldJoin.map(sanitizeResolvedMember),
    unreadableProjects: preview.unreadableProjects.map((p) => ({
      ...p,
      name: sanitizeReasonText(p.name),
      ...(p.reason !== undefined && { reason: sanitizeReasonText(p.reason) }),
    })),
    ...(preview.lastSeen && {
      lastSeen: preview.lastSeen.map((m) => ({
        ...sanitizeResolvedMember(m),
        machineName: sanitizeDeviceName(m.machineName, 'another computer'),
      })),
    }),
  };
}

function sanitizeCreateHost(host: GroupProjectCreateHost): GroupProjectCreateHost {
  return {
    ...host,
    name: sanitizeDeviceName(host.name, host.machine === null ? 'This computer' : 'another computer'),
    ...(host.reason !== undefined && { reason: sanitizeReasonText(host.reason) }),
  };
}

function sanitizeCreateOutcome(outcome: RemoteCreateOutcome): RemoteCreateOutcome {
  const hostName = sanitizeDeviceName(outcome.hostName, 'another computer');
  if (outcome.status === 'created') {
    return {
      ...outcome,
      hostName,
      project: outcome.project ? sanitizeGroupProject(outcome.project) : null,
    };
  }
  if (outcome.status === 'waiting') {
    return { ...outcome, hostName };
  }
  return { ...outcome, hostName, reason: sanitizeReasonText(outcome.reason) };
}

function groupRefusal(err: unknown): ParityReply | undefined {
  if (!(err instanceof Error)) return undefined;
  const name = err.name;
  const code = (err as { code?: unknown }).code;
  if (name === 'GroupProjectHostError' && typeof code === 'string') {
    const status = code === 'not_found' ? 404
      : code === 'refused' ? 403
        : code === 'not_host' || code === 'network_unavailable' || code === 'changed' || code === 'read_only' ? 409 : 400;
    return refuse(status, code);
  }
  if (name === 'GroupProjectScopeError' && typeof code === 'string') {
    return refuse(code === 'network_unavailable' ? 409 : 400, code);
  }
  if (name === 'GroupProjectNetworkError') return refuse(400, 'invalid_body');
  if (err instanceof GroupProjectError) {
    switch (err.code) {
      case 'agent_not_found': return refuse(404, 'agent_not_found');
      case 'not_host': return refuse(409, 'not_host');
      case 'unlinked_members_pending': return refuse(409, 'unlinked_members_pending');
      case 'invalid_body': return refuse(400, 'invalid_body');
      case 'invalid_scope': return refuse(400, 'invalid_scope');
      case 'network_unavailable': return refuse(409, 'network_unavailable');
    }
  }
  if (/could not be (verified|checked)/i.test(err.message)) return refuse(409, 'inventory_unavailable');
  if (err.message === GROUP_CREATE_REQUEST_MISSING_MESSAGE) return refuse(404, 'request_not_found');
  if (/does not exist\.$/i.test(err.message)) return refuse(404, 'group_project_not_found');
  return undefined;
}

const groupIdFrom = (raw: string): string => idFrom(raw, isValidGroupParityId);

/** A field that may be left out, or `invalid_body`. */
const optional = <T>(value: unknown, isValid: (value: unknown) => value is T): T | undefined => (
  value === undefined || isValid(value) ? value as T | undefined : invalidBody()
);

function limitsFrom(body: unknown): { maxPerTopic: number; maxTotal: number } {
  const { maxPerTopic, maxTotal } = bodyFields(body, ['maxPerTopic', 'maxTotal']);
  const isLimit = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;
  return isLimit(maxPerTopic) && isLimit(maxTotal) ? { maxPerTopic, maxTotal } : invalidBody();
}

function memberFrom(body: unknown): string {
  const { agentId } = bodyFields(body, ['agentId']);
  return isValidGroupMemberAddress(agentId) ? agentId : invalidBody();
}

type Step = ParityAccess['step'];

/** The change runs inside the group's lock already, and membership is reconciled after it. */
const HELD = { withinExclusive: true, skipReconcile: true };

export function createAnnexGroupParityHost(deps: AnnexGroupParityDeps = getDefaultDeps()) {
  const maxBytes = deps.maxResponseBytes ?? GROUP_PARITY_MAX_RESPONSE_BYTES;

  /** Answers with what `run` reads, or with the refusal a group project's own error stands for. */
  const read = (authorized: () => boolean, run: (step: Step) => Promise<unknown>): Promise<ParityReply> =>
    whileAuthorized(authorized, ({ step }) => step(async () => cappedOk(await run(step), maxBytes), groupRefusal));

  /** The same, about one group. */
  const readGroup = (run: (id: string, step: Step) => Promise<unknown>) => (idRaw: string, authorized: () => boolean) =>
    read(authorized, (step) => run(groupIdFrom(idRaw), step));

  const groupMissing = (): never => answerWith(refuse(404, 'group_project_not_found'));

  const listGroups = (params: URLSearchParams, authorized: () => boolean) => read(authorized, async (step) => {
    const page = pageFrom(queryValues(params, ['offset', 'limit']), GROUP_PARITY_MAX_LIST_LIMIT);
    const { items, ...rest } = pageOf(await step(() => deps.listGroups()), page);
    return { projects: items.map(sanitizeGroupProject), ...rest };
  });

  const getGroup = readGroup(async (id, step) => {
    const project = await step(() => deps.getGroup(id));
    return project ? { project: sanitizeGroupProject(project) } : groupMissing();
  });

  const scopeOptions = (authorized: () => boolean) => read(authorized, async (step) => ({ options: await step(() => deps.scopeOptions()) }));

  const operations = readGroup(async (id, step) => ({ operations: sanitizeOperations(await step(() => deps.operations(id))) }));

  const getRetention = readGroup(async (id, step) => {
    const metadata = (await step(() => deps.getRegistryGroup(id)))?.metadata;
    // Match local IPC exactly: return saved limits or {500, 2500} defaults without clamping or rewriting metadata.
    return { maxPerTopic: (metadata?.maxPerTopic as number) ?? 500, maxTotal: (metadata?.maxTotal as number) ?? 2500 };
  });

  const estimateTrim = (idRaw: string, params: URLSearchParams, authorized: () => boolean) => read(authorized, async (step) => {
    const id = groupIdFrom(idRaw);
    const limits = queryValues(params, ['maxPerTopic', 'maxTotal']);
    const [maxPerTopic, maxTotal] = [countFrom(limits.maxPerTopic), countFrom(limits.maxTotal)];
    if (maxPerTopic < 1 || maxTotal < 1) return invalidQuery();
    if (!(await step(() => deps.getRegistryGroup(id)))) return groupMissing();
    return { wouldRemove: await step(() => deps.estimateTrim(id, maxPerTopic, maxTotal)) };
  });

  const listMembers = readGroup(async (id, step) => ({ membership: sanitizeMembership(await step(() => deps.describeMembership(id))) }));

  const previewAutoJoin = (body: unknown, authorized: () => boolean) => read(authorized, async (step) => {
    const { scope, options: given } = bodyFields(body, ['scope', 'options']);
    if (!isValidGroupScopeInput(scope)) return invalidBody();
    const options = optional(given, isValidGroupMembershipOptionsInput);
    const preview = await step(() => (options ? deps.previewAutoJoin(scope, options) : deps.previewAutoJoin(scope)));
    return { preview: sanitizeAutoJoinPreview(preview) };
  });

  const getCoverage = (params: URLSearchParams, authorized: () => boolean) => read(authorized, async (step) => {
    const { groupProjectId, ...where } = queryValues(params, ['groupProjectId', 'offset', 'limit']);
    if (groupProjectId !== undefined && !isValidGroupParityId(groupProjectId)) return invalidQuery();
    const page = pageFrom(where, GROUP_PARITY_MAX_LIST_LIMIT);
    const { items, ...rest } = pageOf(await step(() => (groupProjectId === undefined ? deps.listCoverage() : deps.listCoverage(groupProjectId))), page);
    return { coverage: items, ...rest };
  });

  const getRoster = readGroup(async (id, step) => ({ roster: await step(() => deps.describeRoster(id)) }));

  /** Runs what changes the group, with access checked again before each effect it has. */
  type Within = <T>(mutate: () => Promise<T>) => Promise<T>;

  /** A route that changes one group. `parse` reads the body before anything is asked. */
  function changeGroup<Input>(parse: (body: unknown) => Input, run: (id: string, input: Input, within: Within) => Promise<unknown>) {
    return (idRaw: string, body: unknown, authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, async (access) => {
      const groupProjectId = groupIdFrom(idRaw);
      const input = parse(body);
      const effects: GroupWriteScope['effects'] = new Set();
      return changing(access, { made: () => effects.size > 0, ended: OUTCOME_UNKNOWN, failed: OUTCOME_UNKNOWN, refusal: groupRefusal }, async (check) => {
        const scope: GroupWriteScope = { groupProjectId, active: true, effects, check };
        return cappedOk(await run(groupProjectId, input, (mutate) => deps.withGroupWriteScope(scope, mutate)), maxBytes);
      });
    });
  }

  const dismissRefusals = changeGroup(emptyBody, async (id, _input, within) => {
    await within(() => deps.dismissRefusals(id));
    return { dismissed: true };
  });

  const saveRetention = changeGroup(limitsFrom, async (id, { maxPerTopic, maxTotal }, within) => {
    const trimmed = await deps.exclusive(id, () => within(() => deps.setRetention(id, maxPerTopic, maxTotal, { withinExclusive: true })));
    await deps.touchRegistry();
    return { saved: true, trimmed };
  });

  // Note: PTY injection does not verify PTY process identity, matching local group-project:inject-message.
  const injectMessage = (body: unknown, authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, async ({ step, check }) => {
    const { agentId, message } = bodyFields(body, ['agentId', 'message']);
    if (!isValidGroupParityId(agentId) || typeof message !== 'string' || message.length === 0) return invalidBody();
    if (Buffer.byteLength(message, 'utf8') > GROUP_PARITY_MAX_MESSAGE_BYTES) return refuse(413, 'payload_too_large');
    const reg = await step(() => deps.getAgentRegistration(agentId));
    if (!reg) return refuse(404, 'agent_not_found');
    const runtime = await step(() => deps.getAgentRuntime(agentId));
    if (!runtime) return refuse(409, 'runtime_unsupported');
    const beforeInput = (): void => check();
    await step(async () => {
      if (runtime.kind === 'pty') {
        const timing = (await deps.getPasteSubmitTiming(reg.orchestrator)) ?? DEFAULT_PASTE_SUBMIT_TIMING;
        beforeInput();
        await deps.injectPtyText(agentId, message, timing, beforeInput);
      } else {
        beforeInput();
        await deliverWithRuntime(runtime, message, { asleep: 'refuse', busy: 'send', options: { source: 'group_project' }, beforeInput }, () => new Error('runtime_unsupported'));
      }
    }, undefined, (sent) => (sent ? OUTCOME_UNKNOWN : undefined));
    return { ...cappedOk({ injected: true }, maxBytes), committed: true };
  });

  const setOwnGrant = (idRaw: string, body: unknown, author: WriteAuthor, authorized: () => boolean) => changeGroup((raw) => {
    const { grant, mode } = bodyFields(raw, ['grant', 'mode']);
    return isGroupParityOwnGrant(grant) && isGroupParityOwnGrantMode(mode) ? { grant, mode } : invalidBody();
  }, async (id, { grant, mode }, within) => {
    await deps.exclusive(id, () => within(() => deps.setOwnGrant(id, grant, mode, { author, withinExclusive: true })));
    return { roles: await deps.describeRoles(id) };
  })(idRaw, body, authorized);

  /** Changes who is in a group, and answers with who is in it then. */
  const changeMembers = <Input>(parse: (body: unknown) => Input, mutate: (id: string, input: Input, options: typeof HELD) => Promise<unknown>) =>
    changeGroup(parse, async (id, input, within) => {
      await deps.exclusive(id, () => within(() => mutate(id, input, HELD)));
      // Run global membership reconcile outside BOTH exclusive() and withGroupWriteScope()
      // so it cannot trip run()'s re-entrancy guard or another group's GroupWriteScope check.
      await deps.reconcileMembership();
      return { membership: sanitizeMembership(await deps.describeMembership(id)) };
    });

  const answerAutoJoinOffer = changeMembers((body) => {
    const { accept } = bodyFields(body, ['accept']);
    return typeof accept === 'boolean' ? accept : invalidBody();
  }, (id, accept, options) => deps.answerAutoJoinOffer(id, accept, options));

  const addMember = changeMembers(memberFrom, (id, agentId, options) => deps.addMember(id, agentId, options));

  const excludeMember = changeMembers(memberFrom, (id, agentId, options) => deps.excludeMember(id, agentId, options));

  const confirmUnlinkedMembers = changeMembers((body) => {
    const { confirmLeaving } = bodyFields(body, ['confirmLeaving']);
    return isValidGroupConfirmLeavingInput(confirmLeaving) ? confirmLeaving : invalidBody();
  }, (id, confirmLeaving, options) => deps.confirmUnlinkedMembers(id, confirmLeaving, options));

  const setAutomaticMembership = changeMembers((body): GroupProjectMembershipOptions => (
    isValidGroupAutomaticMembershipInput(body) ? { autoJoin: body.autoJoin, includeLinkedComputers: body.includeLinkedComputers } : invalidBody()
  ), (id, membership, options) => deps.setAutomaticMembership(id, membership, options));

  const listCreateHosts = (authorized: () => boolean) => read(authorized, async (step) => (
    { hosts: (await step(() => deps.listCreateHosts())).map(sanitizeCreateHost) }
  ));

  const createOnHost = (body: unknown, authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, async (access) => {
    const { host, name, ...given } = bodyFields(body, ['host', 'name', 'options', 'retryOf']);
    if (!isValidGroupCreateHostTarget(host) || !isValidGroupCreateName(name)) return invalidBody();
    const options = optional(given.options, isValidGroupCreateOptionsInput);
    const retryOf = optional(given.retryOf, isValidGroupCreateRequestId);
    if (retryOf === undefined && options?.scope?.reach !== 'network') return invalidBody();
    let committed = false;
    return changing(access, { made: () => committed, ended: OUTCOME_UNKNOWN, failed: OUTCOME_UNKNOWN, refusal: groupRefusal }, async (check) => {
      const guard: RemoteCreateCommitGuard = { assertAuthorized: check, onCommitted: () => { committed = true; } };
      return cappedOk({ outcome: sanitizeCreateOutcome(await deps.createOnHost(host, name, options, retryOf, guard)) }, maxBytes);
    });
  });

  return {
    listGroups,
    getGroup,
    scopeOptions,
    operations,
    getRetention,
    estimateTrim,
    listMembers,
    previewAutoJoin,
    getCoverage,
    getRoster,
    dismissRefusals,
    saveRetention,
    injectMessage,
    answerAutoJoinOffer,
    setOwnGrant,
    addMember,
    excludeMember,
    confirmUnlinkedMembers,
    setAutomaticMembership,
    listCreateHosts,
    createOnHost,
  };
}

export function createDefaultAnnexGroupParityHost() {
  return createAnnexGroupParityHost(getDefaultDeps());
}
