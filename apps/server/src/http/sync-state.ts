import { maxTimelineSubjectIds, subjectDirectory, type Subject } from '@st-vault/api-schema';
import type { AccountSyncPort, ArchivePort, MediaChange, SupervisorPort } from '../ports.js';
import type { ResourceMonitor } from '../runtime/resources.js';
import type { SettingsStore } from '../runtime/settings.js';
import type { createArchiveReasons } from '../account/archive-reasons.js';
import type { SyncSnapshot } from './sync.js';

interface Options {
  archive: Pick<ArchivePort, 'listSubjects' | 'syncRevisions'>;
  supervisor: Pick<SupervisorPort, 'states'>;
  accountSync: Pick<AccountSyncPort, 'status'>;
  archiveReasons?: Pick<ReturnType<typeof createArchiveReasons>, 'snapshot'>;
  resources?: Pick<ResourceMonitor, 'get'>;
  settings?: Pick<SettingsStore, 'get'>;
  keyCount: () => number;
}

export function accountFingerprint(account: ReturnType<AccountSyncPort['status']>): string {
  return JSON.stringify([
    account.connected,
    account.profile,
    account.origin,
    account.error,
    account.needsReconnect,
  ]);
}

type Observation = Pick<Subject, 'observedAtMs' | 'providerStatus'>;
type Observations = Map<string, Observation>;

function renewedSubjects(before: Observations, after: Observations): string[] | undefined {
  if (before.size !== after.size) return;
  const ids: string[] = [];
  for (const [id, current] of after) {
    const previous = before.get(id);
    if (previous?.providerStatus !== current.providerStatus) return;
    if (previous.observedAtMs !== current.observedAtMs) ids.push(id);
    if (ids.length > maxTimelineSubjectIds) return;
  }
  return ids;
}

/** Combine read-side revisions with a scope for routine observation renewals. */
export function createSyncState(options: Options) {
  let previous: { media: number; observations: Observations } | undefined;
  const calendarDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: process.env.TZ ?? 'Asia/Shanghai',
  });
  const affectsCalendar = (fromMs: number | null, today = calendarDate.format(Date.now())) =>
    fromMs === null || calendarDate.format(fromMs) !== today;
  let onlineSubjects = new Set<string>();
  return {
    read: async (): Promise<SyncSnapshot> => {
      const [subjects, revisions] = await Promise.all([
        options.archive.listSubjects({ activity: false }),
        options.archive.syncRevisions(previous?.media),
      ]);
      const states = options.supervisor.states();
      const account = options.accountSync.status();
      const disk = options.resources?.get();
      const archiveReason = options.archiveReasons?.snapshot();
      const observations = new Map(
        subjects.map(({ id, observedAtMs, providerStatus }) => [
          id,
          { observedAtMs, providerStatus },
        ]),
      );
      const renewed = previous && renewedSubjects(previous.observations, observations);
      const changes = revisions.changes;
      const scoped =
        renewed && (previous?.media === revisions.media || changes?.length)
          ? [...new Set([...renewed, ...(changes ?? []).map((change) => change.subjectId)])]
          : [];
      const timelineSubjectIds =
        scoped.length && scoped.length <= maxTimelineSubjectIds ? scoped : undefined;
      let timelineWindow: { fromMs: number; toMs: number } | undefined;
      let timelineRanges: SyncSnapshot['timelineRanges'];
      if (timelineSubjectIds) {
        // Renewals can extend or shorten the tail lease, but cannot rewrite
        // observations before the previous accepted observation time.
        const ranges = [
          ...(changes ?? []),
          ...(renewed ?? []).map((id) => ({
            subjectId: id,
            fromMs: previous?.observations.get(id)?.observedAtMs ?? null,
            toMs: Number.MAX_SAFE_INTEGER,
          })),
        ];
        if (
          ranges.length &&
          ranges.every((range) => range.fromMs !== null && range.toMs !== null)
        ) {
          timelineWindow = {
            fromMs: Math.min(...ranges.map((range) => range.fromMs!)),
            toMs: Math.max(...ranges.map((range) => range.toMs!)),
          };
          if (ranges.length <= maxTimelineSubjectIds)
            timelineRanges = ranges.map(({ subjectId, fromMs, toMs }) => ({
              subjectId,
              fromMs: fromMs!,
              toMs: toMs!,
            }));
        }
      }
      const today = calendarDate.format(Date.now());
      const calendarChanged = !!changes?.some((c) => affectsCalendar(c.fromMs, today));
      const snapshot = {
        subjects: JSON.stringify(
          subjects.map((subject) => [
            subject.id,
            subject.handle,
            subject.formerNames,
            subject.providerStatus,
            subject.monitorEnabled,
            subject.archived,
            subject.archiveReason ?? archiveReason?.(subject),
            subject.autoRecord,
            subject.lastKnownStatus,
            states[subject.id],
          ]),
        ),
        timeline: JSON.stringify([
          revisions.media,
          subjects.map(({ id, observedAtMs, providerStatus }) => [
            id,
            observedAtMs,
            providerStatus,
          ]),
        ]),
        events: String(revisions.events),
        personal: String(revisions.personal),
        playback: '',
        account: accountFingerprint(account),
        keys: String(options.keyCount()),
        system: JSON.stringify([
          disk?.lowSpace,
          disk?.error,
          options.settings?.get(),
          account.error,
          account.needsReconnect,
        ]),
        timelineSubjectIds,
        timelineWindow,
        timelineRanges,
        calendarChanged,
      };
      previous = { media: revisions.media, observations };
      onlineSubjects = new Set(
        subjects
          .filter((subject) => subjectDirectory(subject).group === 'ONLINE')
          .map((subject) => subject.id),
      );
      return snapshot;
    },
    affectsCalendar,
    affectsDirectory(change: MediaChange): boolean {
      // Recording recency can reorder offline and archive rows.
      return change.kind === 'delete' || !onlineSubjects.has(change.segment.subjectId);
    },
  };
}
