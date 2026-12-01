import type { PublicStatus, StatusHistoryBucket } from '@st-vault/api-schema';
import { dominantStatus, hasSecondaryLiveStatus } from '@st-vault/api-schema';
export interface StatusBand extends StatusHistoryBucket {
  status: PublicStatus;
  mixedLive?: boolean;
}
export function statusBands(buckets: StatusHistoryBucket[], overview = false): StatusBand[] {
  const bands: StatusBand[] = [];
  for (const bucket of buckets) {
    const status = dominantStatus(bucket);
    const mixedLive = overview && hasSecondaryLiveStatus(bucket, status);
    const previous = bands[bands.length - 1];
    if (
      previous?.status === status &&
      !mixedLive &&
      !previous.mixedLive &&
      previous.toMs === bucket.fromMs
    ) {
      previous.toMs = bucket.toMs;
      for (const item of Object.keys(previous.durationsMs) as PublicStatus[])
        previous.durationsMs[item] += bucket.durationsMs[item];
    } else bands.push({ ...bucket, status, mixedLive, durationsMs: { ...bucket.durationsMs } });
  }
  return bands;
}
