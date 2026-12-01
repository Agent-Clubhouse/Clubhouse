# Disjoint snapshot update recovery

Implementation and static checks only. Runtime acceptance on two desktops and a phone is **NOT RUN**.

The new GET `/api/v1/annex/update-recovery` has its own version-1 representation. It returns host identity, snapshot range, current/available app versions, update status and only the host's app-update approval. It requires the existing pinned mTLS pairing and uses the existing `places.app` projection. It returns no project catalog or other approvals and disables caching. Builds predating this endpoint cannot gain it retroactively; a 404 reports recovery unavailable without pretending to have requested an update.

A disjoint snapshot still retires and closes the snapshot socket. Ordinary reads and commands retain their connected-stream admission. The private recovery transport can use a known host address only for a live pinned pairing whose sole connection failure is an incompatible snapshot range. It keeps the existing trust, connection epoch, address, request cancellation and response bounds. Recovery stays available during reconnect attempts while the retained failure is snapshot incompatibility; ordinary commands still require their normal admission. Existing reverse routing remains available. There is no unpinned or plaintext fallback.

The dedicated main-frame IPC accepts only read, check, request and an explicit human answer. Mutations use the existing `/mobile/commands` endpoint, epoch and command receipts. An answer must match the freshly read app-update request id and an offered answer; it cannot answer another grant class. No model-facing answer tool is added. Closing the human window aborts pending work. The UI explains both restart modes and working agents before presenting buttons. A missing command response is an unknown outcome, never a successful installation. After a completed Restart now answer, losing the follow-up read instead shows the confirmed approval and expected restarting state; it does not invite a second approval. HTTP refusals and non-JSON command responses produce fixed, visible errors.

Recovery responses are validated in main before reaching the renderer, including the complete update/request shape, snapshot range and approval fields. The host returns at most 50 working agents with bounded identifiers/names and the actual total; the UI labels omitted agents. No new IPC channel is introduced by #4058.

## Deferred runtime checks

- Pair desktop A and host B with disjoint snapshot ranges. Confirm the old snapshot socket closes, no snapshots/events are admitted, and ordinary chat/files/settings/agent commands remain unavailable.
- From A's Annex device settings, open B's update recovery. Verify B's identity and version/range, check for an update, refresh download status and request its update.
- Review B's app approval from A and from the phone. Only the chosen human click answers it. Test Restart when idle, Restart now, Cancel, expired requests and competing answers; observe B's actual outcome.
- Revoke/re-pair B during the recovery read and between read and answer. Change its certificate or address, disable Annex client, disconnect, and close the human window. Verify no action is silently moved to another host, no ordinary command becomes available, and unknown outcomes are visible.
- Test an old host without this endpoint. Verify the explicit unavailable message and the unchanged ordinary connection fallback.
- After B updates, reconnect through normal negotiation and verify snapshots and ordinary controls recover without losing the existing reverse route.
