import type { CoverageResponse, MediaTimeRange, StatusHistoryResponse } from '@st-vault/api-schema';
import { statusBands, type StatusBand } from './status-bands';
import { subtractRanges } from '../../shared/lib/time-ranges';

interface TrackCoverage extends CoverageResponse {
  /** Present only for a browser-assembled window spanning more than one archive revision. */
  revisionSpans?: (MediaTimeRange & { revision: number })[];
}
export interface TrackData {
  pendingRanges?: MediaTimeRange[];
  refreshRanges?: MediaTimeRange[];
  coverage: TrackCoverage;
  bands: StatusBand[];
}
export function coversWindow(data: TrackData, from: number, to: number): boolean {
  return data.coverage.fromMs <= from && data.coverage.toMs >= to;
}
export interface WorkbenchResponse {
  rows: {
    subjectId: string;
    pendingRanges?: MediaTimeRange[];
    refreshRanges?: MediaTimeRange[];
    coverage: TrackCoverage;
    status: StatusHistoryResponse;
  }[];
}
/** Both timeline scales consume the same bounded read model. */
export function trackData(row: WorkbenchResponse['rows'][number], overview = false): TrackData {
  const pending = row.pendingRanges;
  // A current footprint resolves both absence and presence for the recording rail.
  // Its density still refreshes in the background without bringing back the sweep.
  const observed =
    pending?.length && row.coverage.visibleUnitRanges?.length
      ? row.coverage.visibleUnitRanges.flatMap((proof) =>
          subtractRanges(
            [proof],
            (row.coverage.revisionSpans ?? [row.coverage]).filter(
              (p) => p.revision > proof.revision,
            ),
          ),
        )
      : [];
  const visiblePending = pending && observed.length ? subtractRanges(pending, observed) : pending;
  const refresh = row.refreshRanges ?? (observed.length ? pending : undefined);
  return {
    ...(refresh?.length ? { refreshRanges: refresh } : {}),
    ...(visiblePending?.length ? { pendingRanges: visiblePending } : {}),
    coverage: row.coverage,
    bands: statusBands(row.status.buckets, overview),
  };
}
