import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { LiveProgress } from '@st-vault/api-schema';
import { ApiError, request } from '../../shared/lib/api';
import { useSyncRefresh } from '../../shared/lib/sync';

type Listener = (progress: LiveProgress) => void;
type Subscribe = (subjectId: string, listener: Listener) => () => void;
const Subscriptions = createContext<Subscribe | null>(null);

export function MonitorProgress({
  children,
  onUnauthorized,
}: {
  children: ReactNode;
  onUnauthorized: () => void;
}): JSX.Element {
  const listeners = useRef(new Map<string, Listener>());
  const [active, setActive] = useState(false);
  const subscribe = useCallback<Subscribe>((subjectId, listener) => {
    listeners.current.set(subjectId, listener);
    if (listeners.current.size === 1) setActive(true);
    return () => {
      if (listeners.current.get(subjectId) !== listener) return;
      listeners.current.delete(subjectId);
      if (!listeners.current.size) setActive(false);
    };
  }, []);
  // One playback invalidation can affect every tile. Read the owner's states once.
  useSyncRefresh(
    ['playback'],
    async (signal) => {
      const observed = new Map(listeners.current);
      try {
        const values = await request<Record<string, LiveProgress>>('/api/live/progress', {
          signal,
        });
        if (!signal.aborted)
          for (const [id, listener] of observed)
            if (values[id] && listeners.current.get(id) === listener) listener(values[id]);
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) {
          onUnauthorized();
          return { status: 'stop' };
        }
        throw cause;
      }
      return undefined;
    },
    active,
  );
  return <Subscriptions.Provider value={subscribe}>{children}</Subscriptions.Provider>;
}

export function useMonitorProgress(
  subjectId: string,
  attempt: number,
  active: boolean,
  notify: Listener,
): void {
  const subscribe = useContext(Subscriptions);
  const latest = useRef(notify);
  latest.current = notify;
  useEffect(() => {
    return active && subscribe ? subscribe(subjectId, (value) => latest.current(value)) : undefined;
  }, [subjectId, attempt, active, subscribe]);
}
