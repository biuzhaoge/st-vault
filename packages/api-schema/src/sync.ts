export const syncTopics = [
  'seen',
  'subjects',
  'timeline',
  'events',
  'account',
  'keys',
  'system',
  'personal',
  'playback',
] as const;

export type SyncTopic = (typeof syncTopics)[number];
export const maxTimelineSubjectIds = 64;

export interface SyncChange {
  topics: SyncTopic[];
  /** Scope of timeline/seen, or of a standalone personal commit. A mixed heartbeat's personal revision is global. */
  timelineSubjectIds?: readonly string[];
  timelineWindow?: { fromMs: number; toMs: number };
  timelineRanges?: readonly { subjectId: string; fromMs: number; toMs: number }[];
  calendarChanged?: boolean;
}
