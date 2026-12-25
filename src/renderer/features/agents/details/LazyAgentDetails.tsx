import { lazyView } from '../../../components/lazy-view';

/** Loads AgentDetails (and its cards) on first open of the details drawer (#4515). */
export const AgentDetails = lazyView(
  'Agent details',
  async () => (await import(/* webpackChunkName: "agent-details" */ './AgentDetails')).AgentDetails,
);

/** Loads RemoteAgentDetailsView on first remote details or helper strip render (#4515). */
export const RemoteAgentDetailsView = lazyView(
  'Agent details',
  async () => (await import(/* webpackChunkName: "agent-details" */ './RemoteAgentDetailsView')).RemoteAgentDetailsView,
);
