import { remoteCommand } from '../../services/remote-commands';
/**
 * Start new chat (#3043, once Clear chat): the Dispatcher's ⋯ menu starts its
 * conversation over, after a confirm. The menu has nowhere to draw the confirm,
 * so it asks through requestClearChat and the agent dialog host draws it
 * (ClearChatHost). Starting a new chat never touches what the Dispatcher remembers.
 *
 * Restart Dispatcher (#3240, once Start fresh) is the recovery action: it
 * restarts both processes, keeping the chat: requestStartFresh, drawn by
 * StartFreshHost. The legacy wire scopes stay 'work' and
 * 'both' (#3616).
 */
import { useId } from 'react';
import { create } from 'zustand';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { useToastStore } from '../../stores/toastStore';
import { reportChromeActionFailed, type ChromeAction } from '../../chrome/telemetry';
import { useBusy } from '../../hooks/useSaving';
import { errorText } from '../../../shared/error-text';

/** Reports a failure and says it in a toast: the dialog has no line for it. */
const toastFailure = (action: ChromeAction, failed: string) => (err: unknown) => {
  reportChromeActionFailed(action, err);
  const text = `${failed} ${errorText(err)}`;
  useToastStore.getState().addToast(text, 'error');
  return text;
};

const useClearChatRequest = create<{ name: string | null }>(() => ({ name: null }));

/** Ask to clear the Dispatcher's chat: the host shows the confirm. */
export function requestClearChat(name: string): void {
  useClearChatRequest.setState({ name });
}

export function ClearChatHost() {
  const name = useClearChatRequest((s) => s.name);
  const { busy, run } = useBusy();
  const bodyId = useId();
  if (!name) return null;
  const close = () => useClearChatRequest.setState({ name: null });
  const confirm = () => run(async () => {
    await window.clubhouse.dispatcher.clearChat();
    close();
  }, toastFailure('dispatcher_clear_chat', "Couldn't start a new chat."));
  return (
    <Modal
      open
      onClose={close}
      title="Start a new chat?"
      aria-describedby={bodyId}
      testId="dispatcher-clear-chat-confirm"
      footer={<>
        <Button onClick={close} disabled={busy}>Cancel</Button>
        <Button kind="primary" onClick={() => void confirm()} disabled={busy} data-testid="dispatcher-clear-chat-confirm-button">Start new chat</Button>
      </>}
    >
      <p id={bodyId} className="text-[13px] text-ctp-subtext1">
        The chat starts over. {name} still remembers what you decided and who is doing what, and keeps working on what it is handling. Your agents, connections and Actions stay as they are.
      </p>
    </Modal>
  );
}

const useStartFreshRequest = create<{ name: string | null; satelliteId?: string }>(() => ({ name: null }));

/** Ask to start the Dispatcher fresh: the host shows the choice. */
export function requestStartFresh(name: string, satelliteId?: string): void {
  useStartFreshRequest.setState({ name, satelliteId });
}

export function StartFreshHost() {
  const { name, satelliteId } = useStartFreshRequest();
  const { busy, run } = useBusy();
  const bodyId = useId();
  if (!name) return null;
  const close = () => useStartFreshRequest.setState({ name: null });
  const restart = () => run(async () => {
    if (satelliteId) await remoteCommand(satelliteId, { type: 'dispatcher.restart', scope: 'work' });
    else await window.clubhouse.dispatcher.startFresh('work');
    close();
  }, toastFailure('dispatcher_restart', "Couldn't restart the Dispatcher."));
  return (
    <Modal
      open
      onClose={close}
      title="Restart Dispatcher?"
      aria-describedby={bodyId}
      width="w-[420px]"
      testId="dispatcher-start-fresh-confirm"
      footer={<>
        <Button onClick={close} disabled={busy}>Cancel</Button>
        <Button kind="primary" onClick={() => void restart()} disabled={busy} data-testid="dispatcher-start-fresh-work">Restart</Button>
      </>}
    >
      <div id={bodyId} className="flex flex-col gap-2 text-[13px] text-ctp-subtext1">
        <p>
          Use this when {name} stops responding or keeps failing at its work. Your chat and its context stay. Queued messages continue only if their sender is still allowed and Restart succeeds within 30 minutes. Work already given to other agents keeps going.
        </p>
        <p>
          Work already under way may have an unknown outcome and will not be repeated automatically. Pending approvals are withdrawn. Memory, agents, connections, Actions and settings stay. If {name} is asleep, it stays asleep until its next wake.
        </p>
      </div>
    </Modal>
  );
}
