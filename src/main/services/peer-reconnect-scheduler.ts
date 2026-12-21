interface PeerReconnectHandler {
  onReachable(machine: string): void;
  onRetry?(machine: string): void;
}

export interface PeerReconnectSubscription {
  scheduleRetry(machine: string, delayMs: number, options?: { keepEarlier?: boolean }): void;
  hasRetry(machine: string): boolean;
  cancelRetry(machine: string): void;
  cancelAllRetries(): void;
  unsubscribe(): void;
}

export interface PeerReconnectScheduler {
  subscribe(handler: PeerReconnectHandler): PeerReconnectSubscription;
  stop(): void;
}

export function createPeerReconnectScheduler(
  onConnected: (listener: (machine: string) => void) => () => void,
): PeerReconnectScheduler {
  const subscriptions = new Map<PeerReconnectSubscription, PeerReconnectHandler>();
  let stopped = false;
  const offConnected = onConnected((machine) => {
    const key = machine.toLowerCase();
    const current = [...subscriptions];
    for (const [subscription] of current) subscription.cancelRetry(key);
    for (const [subscription, handler] of current) {
      if (!subscriptions.has(subscription)) continue;
      try {
        handler.onReachable(key);
      } catch {
        // telemetry-exempt: isolate subscribers as the transport does; features own delivery error reporting.
      }
    }
  });

  return {
    subscribe(handler) {
      const retries = new Map<string, { timer: ReturnType<typeof setTimeout>; at: number }>();
      const subscription: PeerReconnectSubscription = {
        scheduleRetry(machine, delayMs, options) {
          if (!subscriptions.has(subscription)) return;
          const key = machine.toLowerCase();
          const at = Date.now() + delayMs;
          const pending = retries.get(key);
          if (options?.keepEarlier && pending && pending.at <= at) return;
          subscription.cancelRetry(key);
          const timer = setTimeout(() => {
            retries.delete(key);
            if (handler.onRetry) handler.onRetry(key);
            else handler.onReachable(key);
          }, delayMs);
          timer.unref?.();
          retries.set(key, { timer, at });
        },
        hasRetry(machine) {
          return retries.has(machine.toLowerCase());
        },
        cancelRetry(machine) {
          const key = machine.toLowerCase();
          const pending = retries.get(key);
          if (pending) clearTimeout(pending.timer);
          retries.delete(key);
        },
        cancelAllRetries() {
          for (const { timer } of retries.values()) clearTimeout(timer);
          retries.clear();
        },
        unsubscribe() {
          subscriptions.delete(subscription);
          subscription.cancelAllRetries();
        },
      };
      if (!stopped) subscriptions.set(subscription, handler);
      return subscription;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      for (const subscription of subscriptions.keys()) subscription.unsubscribe();
      offConnected();
    },
  };
}
