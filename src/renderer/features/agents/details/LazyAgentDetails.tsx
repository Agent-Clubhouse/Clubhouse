import { createPortal } from 'react-dom';
import type { ComponentProps } from 'react';
import { lazyView } from '../../../components/lazy-view';
import type { RemoteAgentDetailsView as RealRemoteAgentDetailsView } from './RemoteAgentDetailsView';

type RemoteAgentDetailsViewProps = ComponentProps<typeof RealRemoteAgentDetailsView>;

/** Loads AgentDetails (and its cards) on first open of the details drawer (#4515). */
export const AgentDetails = lazyView(
  'Agent details',
  async () => (await import(/* webpackChunkName: "agent-details" */ './AgentDetails')).AgentDetails,
);

let remoteLoaded = false;

const LazyRemoteAgentDetailsView = lazyView<RemoteAgentDetailsViewProps>(
  'Agent details',
  async () => {
    const mod = await import(/* webpackChunkName: "agent-details" */ './RemoteAgentDetailsView');
    remoteLoaded = true;
    return mod.RemoteAgentDetailsView;
  },
  null,
  (failure, props) => {
    if (props.readEnabled === false) return null;
    if (props.helpersOnly) {
      return props.inlineTarget ? createPortal(failure, props.inlineTarget) : null;
    }
    return failure;
  },
);

/**
 * Loads RemoteAgentDetailsView on first active remote details or helper strip render (#4515).
 * Before the chunk loads, `readEnabled === false` stays inert without triggering a download
 * or rendering into SleepingAgent's side-column flex row; once loaded it delegates directly
 * so toggling `readEnabled` preserves the real view's mount lifecycle.
 */
export const RemoteAgentDetailsView = Object.assign(
  function RemoteAgentDetailsViewGuard(props: RemoteAgentDetailsViewProps) {
    if (!remoteLoaded && props.readEnabled === false) return null;
    return <LazyRemoteAgentDetailsView {...props} />;
  },
  { preload: LazyRemoteAgentDetailsView.preload },
);
