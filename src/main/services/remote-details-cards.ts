import { actionDetailsNames } from './actions/details-names';
import type { RemoteDetailsCard } from '../../shared/remote-agent-details';
import { getAgentCanvasMemberships } from './canvas-store-reader';
import { row } from './remote-details-presentation';

export { readConnectionCard } from './remote-connection-card';

export async function readActionCard(c: RemoteDetailsCard, agentId: string, projectId: string, dispatcher = false, selectedNames?: { agentName?: string; projectName?: string }) {
  const { readActionDetailsForAgent, peekActionProjectName } = await import(/* webpackChunkName: "actions" */ './actions');
  const resolver = actionDetailsNames(peekActionProjectName, { agentId, projectId, ...selectedNames });
  const fields = readActionDetailsForAgent(agentId, projectId, dispatcher, resolver.names);
  c.summary = fields.summary; c.rows = fields.rows; c.notes.push(...fields.notes, ...resolver.notices()); c.omitted += fields.omitted;
}

export async function readCanvasCard(c: RemoteDetailsCard, agentId: string, projectId: string) {
  const hits = await getAgentCanvasMemberships(agentId, projectId, { strict: true });
  c.summary = `on ${hits.length} ${hits.length === 1 ? 'board' : 'boards'}`;
  for (const hit of hits) {
    const before = c.rows.length;
    row(c, hit.name, hit.scope === 'app' ? 'Home' : 'card');
    if (c.rows.length > before && hit.canvasId && hit.viewId && hit.canvasId.length <= 2048 && hit.viewId.length <= 2048) {
      c.rows[c.rows.length - 1].canvas = { scope: hit.scope, canvasId: hit.canvasId, viewId: hit.viewId };
    }
  }
  if (!hits.length) c.state = 'not-applicable';
}
