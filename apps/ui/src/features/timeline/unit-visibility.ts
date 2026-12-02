import type { CoverageResponse, MediaTimeRange, VisibleUnitRange } from '@st-vault/api-schema';
import { subtractRanges } from '../../shared/lib/time-ranges';

export function clipVisibility(proofs: VisibleUnitRange[] | undefined, range: MediaTimeRange) {
  return proofs?.flatMap((proof) => {
    const fromMs = Math.max(proof.fromMs, range.fromMs);
    const toMs = Math.min(proof.toMs, range.toMs);
    if (toMs <= fromMs) return [];
    if (fromMs === proof.fromMs && toMs === proof.toMs) return [proof];
    const spans = proof.spans.flatMap((s) => {
      const lo = Math.max(fromMs, s.fromMs),
        hi = Math.min(toMs, s.toMs);
      return lo < hi ? [{ fromMs: lo, toMs: hi }] : [];
    });
    return [{ fromMs, toMs, revision: proof.revision, spans }];
  });
}

/** A retained density tile and the current logical visibility can have different revisions. */
export function retainVisibility<T extends { coverage: CoverageResponse }>(
  cached: T,
  observations?: VisibleUnitRange[],
): T {
  const incoming = clipVisibility(observations, cached.coverage);
  if (!incoming?.length) return cached;
  const previous = cached.coverage.visibleUnitRanges ?? [];
  const uncovered = (proof: VisibleUnitRange, newer: VisibleUnitRange[]) =>
    subtractRanges([proof], newer).flatMap((piece) => clipVisibility([proof], piece)!);
  const visibleUnitRanges = !previous.length
    ? incoming
    : [
        ...previous.flatMap((proof) =>
          uncovered(
            proof,
            incoming.filter((p) => p.revision >= proof.revision),
          ),
        ),
        ...incoming.flatMap((proof) =>
          uncovered(
            proof,
            previous.filter((p) => p.revision > proof.revision),
          ),
        ),
      ].sort((a, b) => a.fromMs - b.fromMs);
  return { ...cached, coverage: { ...cached.coverage, visibleUnitRanges } };
}

export function emptyUnitRanges(proofs: VisibleUnitRange[] | undefined): MediaTimeRange[] {
  return (
    proofs?.flatMap((proof) =>
      subtractRanges([{ fromMs: proof.fromMs, toMs: proof.toMs }], proof.spans),
    ) ?? []
  );
}
