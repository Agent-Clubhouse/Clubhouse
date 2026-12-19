// Dispatcher changes can arrive during startup. There is no group call to
// check until the desktop or phone has loaded the group service.
let check: (() => Promise<void>) | undefined;

export function registerGroupDispatcherCheck(next: (() => Promise<void>) | undefined): void {
  check = next;
}

export function checkGroupDispatcher(): Promise<void> {
  // As with the former async import, let the Dispatcher finish notifying
  // its listeners before the coordinator reads state or ends a call.
  return Promise.resolve().then(check);
}
