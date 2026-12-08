import { useContext, useState } from 'react';
import type { CallLogRead, VoiceCallCard as VoiceCallCardData } from '../../../../shared/chat/events';
import { Button } from '../../../components/Button';
import { ipcErrorMessage } from '../../../utils/ipc-error';
import { isRemoteAgentId } from '../../../stores/remoteProjectStore';
import { useRemoteChat } from './remote-chat';
import { ChatMediaContext } from './rich/ChatImages';
import { useRichLinks } from './rich/RichLinks';
import { useFileChips } from './rich/FileChips';

/**
 * A voice call's card in the Dispatcher chat: its summary (or that it is
 * pending) and View transcript, which shows the stored call log. Display
 * only; the agent never receives it.
 */
export function VoiceCallCard({ card }: { card: VoiceCallCardData }) {
  const mediaAgent = useContext(ChatMediaContext);
  const richLinks = useRichLinks();
  const fileAgent = useFileChips();
  const remote = !!useRemoteChat() || isRemoteAgentId(richLinks?.agentId || mediaAgent || fileAgent || '');
  const [open, setOpen] = useState(false);
  const [read, setRead] = useState<CallLogRead | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    if (remote) return;
    if (open) { setOpen(false); return; }
    setOpen(true);
    if (read) return;
    setBusy(true);
    setError(null);
    try {
      setRead(await window.clubhouse.dispatcher.readCallLog(card.page));
    } catch (err) {
      // telemetry-exempt: shown to the person in the card; main already logs a failed read
      setError(ipcErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const summary = card.state === 'written' && card.summary ? card.summary
    : card.state === 'unavailable' ? 'No summary could be written.' : 'Summary pending.';
  return (
    <div className="border border-surface-0 rounded-lg p-3 text-[13px]" data-testid="chat-voice-call-card" data-state={card.state}>
      <div className="font-medium text-ctp-text">{card.title}</div>
      <div className={`mt-1 ${card.state === 'written' ? 'text-ctp-subtext0' : 'text-ctp-overlay1'}`} data-testid="chat-voice-call-summary">{summary}</div>
      {!remote && <div className="flex gap-2 mt-2">
        <Button kind="ghost" aria-expanded={open} disabled={busy} onClick={() => { void toggle(); }}>
          {open ? 'Hide transcript' : 'View transcript'}
        </Button>
      </div>}
      {!remote && open && read && (
        <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-words text-[12px] text-ctp-subtext0" data-testid="chat-voice-call-transcript">
          {read.text}{read.truncated ? '\n…' : ''}
        </pre>
      )}
      {!remote && open && error && <div role="alert" className="mt-2 text-[12px] text-ctp-error">{error}</div>}
    </div>
  );
}
