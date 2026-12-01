import type { CoverageResponse, MediaTimeRange, StatusHistoryResponse } from '@st-vault/api-schema';
import { statusBands, type StatusBand } from './status-bands';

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
  return {
    ...(row.refreshRanges?.length ? { refreshRanges: row.refreshRanges } : {}),
    ...(row.pendingRanges?.length ? { pendingRanges: row.pendingRanges } : {}),
    coverage: row.coverage,
    bands: statusBands(row.status.buckets, overview),
  };
}
