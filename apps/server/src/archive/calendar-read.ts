import type { MediaTimeRange } from '@st-vault/api-schema';

interface Flight {
  controller: AbortController;
  work: Promise<MediaTimeRange[]>;
  consumers: number;
}

/** Share only overlapping reads. A media change separates new consumers from
 * the old snapshot without interrupting callers that already own that read. */
export class CalendarRead {
  private readonly flights = new Map<string, Flight>();
  private readonly dates: Intl.DateTimeFormat;
  constructor(zone: string) {
    this.dates = new Intl.DateTimeFormat('en-CA', { timeZone: zone });
  }
  invalidate(fromMs: number | null): void {
    const date = fromMs === null ? null : this.dates.format(fromMs);
    for (const key of this.flights.keys())
      if (date === null || date < key) this.flights.delete(key);
  }
  read(
    at: number,
    start: (signal: AbortSignal) => Promise<MediaTimeRange[]>,
    signal?: AbortSignal,
  ): Promise<MediaTimeRange[]> {
    signal?.throwIfAborted();
    const key = this.dates.format(at);
    let flight = this.flights.get(key);
    if (!flight) {
      const controller = new AbortController();
      flight = { controller, work: start(controller.signal), consumers: 0 };
      this.flights.set(key, flight);
    }
    const owner = flight;
    owner.consumers++;
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = () => {
        if (done) return false;
        done = true;
        signal?.removeEventListener('abort', cancel);
        if (--owner.consumers === 0 && this.flights.get(key) === owner) this.flights.delete(key);
        return true;
      };
      const cancel = () => {
        if (!finish()) return;
        if (!owner.consumers) owner.controller.abort();
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new DOMException('Aborted', 'AbortError'),
        );
      };
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      owner.work.then(
        (days) => {
          if (finish()) resolve(days);
        },
        (error: unknown) => {
          if (finish())
            reject(
              error instanceof Error ? error : new Error('CALENDAR_READ_FAILED', { cause: error }),
            );
        },
      );
    });
  }
}
