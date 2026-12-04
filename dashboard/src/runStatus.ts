import { useSyncExternalStore } from 'react';
import { DASHBOARD_ACCOUNT_CHANGED } from './dashboard-requests.js';

/**
 * The state of this account's run, polled once for the whole page.
 *
 * Two components want this: the shell, to show the Running badge and to
 * notice a run finishing, and the Apply panel, to drive everything it shows.
 * Each used to run its own timer against the same endpoint — one at 2s, one
 * at 1.5s — so every open tab asked the same question about 1.2 times a
 * second and threw half the answers away. There is one timer now, shared by
 * every subscriber, and the page makes half as many requests.
 *
 * The poll lives outside React rather than in a context because it has to
 * outlive individual mounts: the Apply panel unmounts whenever the user looks
 * at another tab, and the shell still needs to know when the run ends.
 */
interface RunStatus {
  priorRunRepairCount?:number;
  bonus?: boolean;
  running: boolean;
  mode: string | null;
  applicationMode: 'auto' | 'semi-auto' | null;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  applied: number;
  prepared: number;
  hasKey?: boolean;
  matchingAvailable?: boolean;
  /** false when a run is active but belongs to a different account — the server withholds every other field then. */
  isOwner: boolean;
  connectionLost?: boolean;
}

/** The faster of the two rates the components used, so nothing became less responsive. */
const POLL_MS = 1_500;

const subscribers = new Set<() => void>();
let timer: number | null = null;
/** The last answer, handed to a new subscriber so it need not wait for the next tick. */
let latest: RunStatus | null = null;
let accountRevision = 0;

async function poll(): Promise<void> {
  const revision = accountRevision;
  try {
    const response = await fetch('/api/run/status');
    if (!response.ok) throw new Error('Status unavailable');
    const status = (await response.json()) as RunStatus;
    if (revision !== accountRevision) return;
    if (typeof status.running !== 'boolean') throw new Error('Status unavailable');
    latest = status;
    for (const notify of subscribers) notify();
  } catch {
    // The server may be restarting; the next tick will pick it up.
    if (latest && revision === accountRevision) {
      latest = { ...latest, connectionLost: true };
      for (const notify of subscribers) notify();
    }
  }
}

if (typeof window !== 'undefined') window.addEventListener(DASHBOARD_ACCOUNT_CHANGED, () => {
  accountRevision++;
  latest = null;
  for (const notify of subscribers) notify();
  if (timer !== null) void poll();
});

function subscribe(notify: () => void) {
  subscribers.add(notify);
  if (timer === null) {
    void poll();
    timer = window.setInterval(() => void poll(), POLL_MS);
  }
  return () => {
    subscribers.delete(notify);
    if (subscribers.size === 0 && timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
  };
}
const snapshot = () => latest;
const serverSnapshot = () => null;

export function useRunStatus(): RunStatus | null {
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot);
}
