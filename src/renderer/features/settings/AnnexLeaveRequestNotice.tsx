import { useEffect, useState } from 'react';
import type { AnnexDevice } from '../../../shared/types';
import type { AnnexLeaveRequest } from '../../../shared/annex-leave-request';
import { Button } from '../../components/Button';
import { NoticeCard } from '../../components/NoticeCard';
import { useBusy } from '../../hooks/useSaving';
import { settingsError } from './SettingsLayout';

/**
 * Another device says this computer was removed from the network. It stays
 * until the person here leaves or this computer is paired again, in a quieter
 * form after Keep. Read again whenever the device list changes,
 * which main also announces when a request arrives or is answered.
 */
export function AnnexLeaveRequestNotice({ devices }: { devices: AnnexDevice[] }) {
  const [request, setRequest] = useState<AnnexLeaveRequest | null>(null);
  const { busy: answering, error, run } = useBusy();

  useEffect(() => {
    let current = true;
    window.clubhouse.annex.getLeaveRequest()
      .then((next) => { if (current) setRequest(next); })
      .catch(() => { /* telemetry-exempt: what's shown stays, and the next device change reads again */ });
    return () => { current = false; };
  }, [devices]);

  if (!request) return null;

  const answer = (leave: boolean) => run(async () => {
    try {
      await window.clubhouse.annex.answerLeaveRequest(request.id, leave);
    } finally {
      // A newer request may have replaced the one answered, or only saving it may be left: show what's waiting now.
      setRequest(await window.clubhouse.annex.getLeaveRequest());
    }
  }, () => "Your answer couldn't be saved. Try again.");

  return (
    <div className="mt-[22px]">
      <NoticeCard
        tone={request.kept ? 'neutral' : 'warning'}
        title={request.ended ? 'This computer left its Annex Network' : request.kept ? 'Removed from its Annex Network' : 'Leave this Annex Network?'}
        testId="annex-leave-request"
        actions={request.ended ? <Button onClick={() => { void answer(true); }} disabled={answering} kind="primary">Try again</Button> : (
          <>
            {!request.kept && <Button onClick={() => { void answer(false); }} disabled={answering} kind="ghost">Keep</Button>}
            <Button onClick={() => { void answer(true); }} disabled={answering} kind={request.kept ? 'ghost' : 'danger'}>Leave network</Button>
          </>
        )}
      >
        {request.ended ? <p>Its pairings with the network have ended, but that isn&apos;t saved yet.</p> : request.kept ? (
          <p>Another device removed this computer from its network. It keeps the devices it has now, but can&apos;t add new ones until you leave the network or pair it again with a computer that removed it.</p>
        ) : (
          <>
            <p>{request.from} says this computer was removed from the network. Leaving ends its pairing with every device in the network.</p>
            <p>If you keep it, this computer keeps the devices it has now, but can&apos;t add new ones until you leave the network or pair it again with a computer that removed it. Computers that already removed it stay disconnected until then.</p>
          </>
        )}
        {error && <p className={settingsError} role="alert">{error}</p>}
      </NoticeCard>
    </div>
  );
}
