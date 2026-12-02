import { useSyncExternalStore } from 'react';
const subscriptions = new Set<() => void>();
const notify = () => subscriptions.forEach((listener) => listener());
function subscribe(listener: () => void) {
  if (!subscriptions.size) document.addEventListener('visibilitychange', notify);
  subscriptions.add(listener);
  return () => {
    subscriptions.delete(listener);
    if (!subscriptions.size) document.removeEventListener('visibilitychange', notify);
  };
}
export function usePageVisible(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => document.visibilityState === 'visible',
    () => true,
  );
}
