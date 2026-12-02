import type { SessionInfo } from '@st-vault/api-schema';
import { useEffect, useRef, useState } from 'react';
import { ApiError, request } from '../../shared/lib/api';
import { messageFor } from '../../shared/lib/errors';
import { setTimeZone } from '../../shared/lib/time';
import {
  activateClient,
  claimOnOpen,
  endClient,
  logoutPending,
  rememberLogout,
  SESSION_ENDED,
  endReason,
  hadWorkbench,
  SESSION_VERIFY,
} from '../../shared/lib/workspace-client';
import { writeWorkspace } from '../../shared/lib/workspace-state';
import { clearPreferences, preferenceKey } from '../timeline/view-preferences';
import { readEntrySession } from './session-entry';

const locked: SessionInfo = { authenticated: false, setupRequired: false };
type LogoutState = 'idle' | 'sending' | 'unconfirmed';

function resetTabView(session: SessionInfo): void {
  const key = preferenceKey(session);
  if (key) {
    clearPreferences(key);
    writeWorkspace(key, null);
  }
}

export function useSession() {
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [sessionError, setSessionError] = useState('');
  const [ended, setEnded] = useState(endReason);
  const [readAttempt, setReadAttempt] = useState(0);
  const initialRead = useRef<AbortController | null>(null);
  const [logoutState, setLogoutState] = useState<LogoutState>(() =>
    logoutPending() ? 'unconfirmed' : 'idle',
  );

  function enter(next: SessionInfo, fresh = true): void {
    if (next.authenticated) {
      if (fresh) resetTabView(next);
      activateClient();
      setEnded(null);
    }
    setTimeZone(next.timeZone ?? 'Asia/Shanghai');
    setSession(next);
  }
  useEffect(() => {
    const ended = (): void => {
      initialRead.current?.abort();
      setEnded(endReason());
      setSession(locked);
      setSessionError('');
      if (endReason() === 'replaced') {
        rememberLogout(false);
        setLogoutState('idle');
      }
    };
    window.addEventListener(SESSION_ENDED, ended);
    return () => window.removeEventListener(SESSION_ENDED, ended);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    initialRead.current = controller;
    const resumingLogout = logoutPending();
    if (endReason()) {
      setSession(locked);
      return;
    }
    void readEntrySession()
      .then((next) => {
        if (controller.signal.aborted) return;
        if (resumingLogout) {
          // A delayed authenticated read must never reopen a locally locked tab.
          if (next.authenticated) return;
          rememberLogout(false);
          setLogoutState('idle');
        } else if (!next.authenticated && hadWorkbench()) {
          endClient('expired');
          return;
        }
        enter(next, claimOnOpen());
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.message === 'session_replaced')
          endClient('replaced');
        else setSessionError(messageFor(error));
      });
    return () => controller.abort();
  }, [readAttempt]);

  useEffect(() => {
    if (!session?.authenticated) return;
    const controller = new AbortController();
    let checking = false;
    const verify = async (): Promise<void> => {
      if (checking) return;
      checking = true;
      try {
        const current = await request<SessionInfo>('/api/session', {
          signal: controller.signal,
          retryReads: false,
        });
        if (!controller.signal.aborted && !current.authenticated) endClient('expired');
      } catch (cause) {
        // A returning page may have missed the end event while offline or in the back/forward cache.
        if (!controller.signal.aborted && !(cause instanceof ApiError && cause.status === 401))
          console.warn(
            'Could not verify the returning workbench',
            cause instanceof Error ? cause.name : 'unknown',
          );
      } finally {
        checking = false;
      }
    };
    const visibility = (): void => {
      if (document.visibilityState === 'visible') void verify();
    };
    const reconnect = (): void => {
      void verify();
    };
    const restored = (event: PageTransitionEvent): void => {
      if (event.persisted) void verify();
    };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pageshow', restored);
    window.addEventListener('online', reconnect);
    window.addEventListener(SESSION_VERIFY, reconnect);
    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pageshow', restored);
      window.removeEventListener('online', reconnect);
      window.removeEventListener(SESSION_VERIFY, reconnect);
    };
  }, [session?.authenticated]);

  function retrySession(): void {
    setSessionError('');
    setReadAttempt((attempt) => attempt + 1);
  }

  async function revokeSession(): Promise<void> {
    initialRead.current?.abort();
    if (session) resetTabView(session);
    endClient('logout');
    rememberLogout(true);
    setSession(locked);
    setLogoutState('sending');
    try {
      await request('/api/logout', { method: 'POST' });
    } catch (error) {
      if (error instanceof ApiError && error.message === 'session_replaced') {
        rememberLogout(false);
        setLogoutState('idle');
        setEnded('replaced');
        return;
      }
      setSessionError(messageFor(error));
      // The mutation may have committed even if its response was lost.
      try {
        const current = await request<SessionInfo>('/api/session');
        if (current.authenticated) {
          setLogoutState('unconfirmed');
          return;
        }
      } catch (readError) {
        if (readError instanceof ApiError && readError.message === 'session_replaced') return;
        setSessionError(messageFor(readError));
        setLogoutState('unconfirmed');
        return;
      }
    }
    rememberLogout(false);
    setSessionError('');
    setLogoutState('idle');
  }

  return { session, enter, ended, sessionError, retrySession, logoutState, revokeSession };
}
