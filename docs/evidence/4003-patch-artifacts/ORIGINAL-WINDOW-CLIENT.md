# Original-window and selected-host controller checkpoint

Part of #4003. This checkpoint adds the main-private Electron-window, pinned-client and held-review bindings. It registers no controller IPC, route, executor or capability and does not yet mount the normal delete dialog.

The main-private controller captures the original sender/main frame/window before host preparation, keeps the host-built review and returned artifact references independently of renderer copies, and admits only one submission on the original transport lifetime. Navigation, render-process termination, destruction and an observed parent/frame mismatch permanently retire that window witness; restoring the previous values cannot revive it. Listeners are released on preparation failure and explicit controller disposal.

The selected-host client uses the existing pinned HTTPS/reverse request transport and captures its connection epoch, trust and original effective saved incarnation (or process-only session object). Cosmetic saved copies retain authority. An equal-scalar saved re-PIN, session replacement or link epoch change retires the original capture. No private incarnation is projected into renderer/wire fields. No shared control or pairing writer changes are included.

A separate read-only status call can use a fresh transport for the original host and receipt ID. A same-owner reconnect can recover the original references and explicitly Save after the original review expired; it never restores the old submit lease. A different pairing gets an unknown disposition and no old references. An authenticated 403 from the original receipt GET is unknown, so a later explicit fresh review is possible without replaying that mutation. References can only be read/saved after observing their exact identity in the held original receipt. Changed target/format/ID/hash/length/expiry is refused.

The actual main binding uses `dialog.showSaveDialog` on the original focused window, the original host artifact read port, the shared Save budget and a final original-window/host/TTL check after the last destination lookup. Destination paths/bytes are never accepted from the renderer. It refuses the host-local retention directory. Cancel performs only the owner/ref probe and retains host bytes. A dispatched failed or retired write is unknown and is not retried automatically.

## Proof scope

Focused tests exercise the actual held controller/window binding with inert Electron/native filesystem/transport effects; separate selected-host tests run the actual Annex client against mocked HTTPS/control transports and real saved-incarnation copy/mint helpers. The source checkpoint includes no actual native picker/write, network peer, TLS handshake or destructive agent effect. Existing disposable peer/artifact reopen and direct/final reverse publication evidence remains separately attributed to prior checkpoints. Physical desktop/phone, platform, same-UID filesystem races and crash/power-loss limits remain open.

The normal dialog, bounded IPC controller registry, reviewed host command registration/executor release and combined MBP security review remain outstanding.
