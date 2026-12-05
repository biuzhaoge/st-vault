import type { EventMeta, MediaDeletionJob, Subject } from '@st-vault/api-schema';
import { useCallback, useRef, useState } from 'react';
import { useDeletionProjections, visibleDeletionJobs } from '../shared/lib/deletion-projection';
import { request } from '../shared/lib/api';
import { clientSignal } from '../shared/lib/workspace-client';
import { messageFor } from '../shared/lib/errors';
import { tr } from '../shared/lib/i18n';
import {
  usePageSync,
  useSyncRefresh,
  syncReadFailure,
  type SyncReadResult,
} from '../shared/lib/sync';
import { reconcileSubjects, subjectGroup } from '../features/directory/subjects';
import type { KeyInfo } from '../features/keys/KeyTools';
import type { RuntimeSettings, SystemInfo } from '../features/status/system';

/** Polls shared workbench resources and invalidates older reads when recording policy changes. */
export function useWorkbenchData(
  {
    historyOpen,
    detailOpen,
    workbenchVisible,
  }: { historyOpen: boolean; detailOpen: boolean; workbenchVisible: boolean },
  onSubjectsRead: (subjects: Subject[]) => void,
) {
  const onRead = useRef(onSubjectsRead);
  onRead.current = onSubjectsRead;
  const owner = clientSignal();
  const [system, setSystem] = useState<SystemInfo | null>(null);
  const [systemError, setSystemError] = useState('');
  const [eventMeta, setEventMeta] = useState<EventMeta | null>(null);
  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [keyInfo, setKeyInfo] = useState<KeyInfo | null>(null);
  const subjectsVersion = useRef(0);
  const systemVersion = useRef(0);
  const settingsVersion = useRef(0);
  const keyVersion = useRef(0);
  const [serverDeletionJobs, setDeletionJobs] = useState<MediaDeletionJob[]>([]);
  const deletionProjections = useDeletionProjections();
  const deletionSnapshot = systemError ? null : system?.deletionJobs;
  const observedDeletions = deletionSnapshot ?? serverDeletionJobs;
  const observedAt = deletionSnapshot ? (system?.capturedAtMs ?? 0) : 0;
  const deletionJobs = visibleDeletionJobs(observedDeletions, observedAt, deletionProjections);
  const [error, setError] = useState('');
  const [keySaving, setKeySaving] = useState(false);
  const keyBusy = keySaving;
  const subjectsRequest = useRef<{ version: number; read: Promise<SyncReadResult> } | null>(null);
  const [subjectsLoaded, setSubjectsLoaded] = useState(false);
  usePageSync(true, system?.settings?.pollMs ?? 5000);
  const loadSubjects = useCallback(
    async (force = false, signal?: AbortSignal): Promise<SyncReadResult> => {
      if (signal?.aborted || owner.aborted || document.visibilityState !== 'visible') return;
      const version = subjectsVersion.current;
      const active = subjectsRequest.current;
      if (active) {
        const previous = await active.read;
        // Every receipt newer than this read can share the same next snapshot.
        if (force && active.version < version) return loadSubjects(true, signal);
        return previous;
      }
      const running = (async (): Promise<SyncReadResult> => {
        try {
          const data = await request<Subject[]>('/api/subjects', { signal });
          if (signal?.aborted || version !== subjectsVersion.current) return;
          setSubjects((current) => reconcileSubjects(current, data));
          setSubjectsLoaded(true);
          setError('');
          onRead.current(data);
        } catch (cause) {
          const result = syncReadFailure(cause, signal);
          if (version !== subjectsVersion.current) return;
          if (signal?.aborted && result.status !== 'retry') return result;
          if (!owner.aborted && (!subjectsLoaded || result.status !== 'retry'))
            setError(tr('主播清单读取失败：{{v0}}', { v0: messageFor(cause) }));
          return result;
        }
      })();
      subjectsRequest.current = { version, read: running };
      const result = await running;
      if (subjectsRequest.current?.read === running) subjectsRequest.current = null;
      return result;
    },
    [subjectsLoaded, owner],
  );
  const loadSystem = useCallback(
    async (signal?: AbortSignal): Promise<SyncReadResult> => {
      if (owner.aborted) return;
      const version = ++systemVersion.current;
      const settingsAtStart = settingsVersion.current;
      try {
        const value = await request<SystemInfo>('/api/system', {
          signal,
          headers: detailOpen ? undefined : { 'x-stv-system-view': 'summary' },
        });
        if (signal?.aborted || version !== systemVersion.current) return;
        // Keep a newer settings receipt while still applying independent health and deletion data.
        setSystem((previous) =>
          previous && settingsAtStart !== settingsVersion.current
            ? { ...value, settings: previous.settings }
            : value,
        );
        setSystemError('');
      } catch (cause) {
        const result = syncReadFailure(cause, signal);
        if (version !== systemVersion.current) return;
        if (signal?.aborted && result.status !== 'retry') return result;
        if (!owner.aborted) setSystemError(messageFor(cause));
        return result;
      }
    },
    [detailOpen, owner],
  );
  function acceptSettings(settings: RuntimeSettings): void {
    // A read begun before the PUT receipt may still hold the previous settings.
    settingsVersion.current++;
    setSystem((previous) => (previous ? { ...previous, settings } : previous));
  }
  const loadKeys = useCallback(async (signal?: AbortSignal): Promise<SyncReadResult> => {
    const version = keyVersion.current;
    try {
      const value = await request<KeyInfo>('/api/keys', { signal });
      if (signal?.aborted || version !== keyVersion.current) return;
      setKeyInfo(value);
    } catch (cause) {
      const result = syncReadFailure(cause, signal);
      if (version !== keyVersion.current) return;
      if (signal?.aborted && result.status !== 'retry') return result;
      return result;
    }
  }, []);
  function acceptKeys(value: KeyInfo): void {
    keyVersion.current++;
    setKeyInfo(value);
  }
  // Deliberately immediate: deferring a directory read past a filter change or a
  // scroll lets the list restore a stale row offset (see tests/e2e/list-scroll.mjs).
  useSyncRefresh(['subjects'], (signal) => loadSubjects(false, signal));
  useSyncRefresh(['keys'], loadKeys, workbenchVisible);
  const trackingDeletion =
    deletionProjections.some((entry) => entry.pendingAdmission === 'uncertain') ||
    deletionJobs.some((job) =>
      ['waiting', 'preparing', 'queued', 'running', 'retry'].includes(job.state),
    );
  useSyncRefresh(['system'], loadSystem, true, detailOpen ? 'panel' : '', {
    onClock: true,
    clockIntervalMs: trackingDeletion ? 0 : detailOpen ? 15000 : 60000,
  });
  useSyncRefresh(
    ['events'],
    async (signal) => {
      setEventMeta(await request<EventMeta>('/api/events/meta', { signal }));
    },
    !historyOpen,
  );
  function refreshSubjectsAfterWrite(): void {
    subjectsVersion.current++;
    void loadSubjects(true).catch((cause: unknown) => setError(messageFor(cause)));
  }
  async function setGlobalRecording(enabled: boolean): Promise<void> {
    systemVersion.current++;
    subjectsVersion.current++;
    try {
      await request('/api/subjects/recording-default', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      setSystem((current) => (current ? { ...current, recordAll: enabled } : current));
      setSubjects((rows) =>
        rows.map((row) =>
          subjectGroup(row) === 'ARCHIVED'
            ? row
            : { ...row, autoRecord: enabled, monitorEnabled: true },
        ),
      );
    } finally {
      systemVersion.current++;
      void loadSystem();
      refreshSubjectsAfterWrite();
    }
  }
  async function setRecording(id: string, record: boolean): Promise<void> {
    subjectsVersion.current++;
    try {
      const updated = await request<Subject>(`/api/subjects/${encodeURIComponent(id)}/policy`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ autoRecord: record, monitorEnabled: true }),
      });
      setSubjects((rows) =>
        rows.map((row) =>
          row.id === id ? { ...updated, unfollowBinding: row.unfollowBinding } : row,
        ),
      );
    } finally {
      refreshSubjectsAfterWrite();
    }
  }
  async function unfollow(subject: Subject): Promise<void> {
    try {
      const result = await request<{ subject: Subject | null }>(
        `/api/account-sync/favorites/${encodeURIComponent(subject.id)}`,
        {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ binding: subject.unfollowBinding }),
        },
      );
      setSubjects((rows) =>
        reconcileSubjects(
          rows,
          rows.flatMap((row) =>
            row.id === subject.id ? (result.subject ? [result.subject] : []) : [row],
          ),
        ),
      );
    } finally {
      refreshSubjectsAfterWrite();
    }
  }
  return {
    system,
    acceptSettings,
    systemError,
    eventMeta,
    setEventMeta,
    subjects,
    subjectsLoaded,
    deletionJobs,
    setDeletionJobs,
    error,
    keyInfo,
    acceptKeys,
    keyBusy,
    setKeySaving,
    loadSystem,
    refreshSubjectsAfterWrite,
    setGlobalRecording,
    setRecording,
    unfollow,
  };
}
