# HOST09 two-item correction

Base: independently reviewed and held `08e284dd2301813e3c1f6743194eec2ef27331a8`, preserved on `mini/4005-startup-observability` with its historical 227 author checks. This corrective branch is `mini/4005-startup-authority-fix`. It does not compose newer main, update #4064, open a PR, or expand the reviewed scope.

The existing-only TLS helpers now return `{options, current}`. `current` is the same original `readStartupFile` witness, not a fresh lookup or a witness for replacement bytes. The client helper retains the server helper's witness. The temporary owner checks it before constructing/listening, in the ready callback, on request entry and after deferred peer I/O immediately before status serialization. The probe checks it before send, on response completion, after its deferred result and at the outer final return. Only the options reach the TLS API, and only the informational DTO reaches the caller.

The listen invocation and ready callback now catch profile/current failures, reject readiness with a bounded error and retire the same owned lease. The coordinator retains the local prompt and awaits that owner's close receipt before continuing initialization. No native callback exception or forgotten readiness promise is used as an outcome.

Focused inert fixtures isolate TLS replacement/withdrawal before construction/listen, during bind, during peer lookup, before probe send, during a deferred reply and between inner completion and final return. They leave identity/peer/config authority intact and assert no private status/result or unauthorized send. The actual existing-only helper fixture atomically replaces equal bytes and then withdraws the disposable TLS file; both returned witnesses stay retired. A deferred-ready profile exception fixture runs the actual coordinator and status owner with mocked callbacks: readiness rejects without a thrown callback, the prompt remains usable, and initialization waits until the manual close receipt.

The focused command covers four affected suites, using the existing lock-matched Vitest 5.1.2 installation, one worker and no file parallelism:

```sh
vitest run --project main src/main/services/annex-startup-status.test.ts src/main/services/annex-startup-probe.test.ts src/main/services/startup-decision.test.ts src/main/services/annex-tls.test.ts -t 'startup-only listener|selected startup probe|pre-dialog startup coordinator|existing-only startup credentials' --maxWorkers=1 --no-file-parallelism
```

The delivery receipt supplies the exact corrective SHA, focused counts and static-check results. Original 227 checks remain attributed only to 08e284dd2. No real socket, dialog, startup, credential repair/rotation, OS setting, restart, installation, device or CI campaign was performed for these corrections. Native platform/device acceptance and final neighbor composition remain deferred; Files4002's two-item closure is required before further handback.
