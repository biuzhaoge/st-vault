import type { DirectoryStepMs } from '@st-vault/api-schema';
import { request } from '../../shared/lib/api';
import { protectionSubjects } from '../../shared/lib/deletion-projection';
import type { WorkbenchResponse } from './track-data';

export function readWorkbench(
  ids: string[],
  fromMs: number,
  toMs: number,
  buckets: number,
  signal: AbortSignal,
  overview = false,
  stepMs?: DirectoryStepMs,
): Promise<WorkbenchResponse> {
  const protection = protectionSubjects(ids);
  const query = `ids=${encodeURIComponent(ids.join(','))}&from=${fromMs}&to=${toMs}&buckets=${buckets}`;
  return request<WorkbenchResponse>(
    `/api/workbench?${query}${overview ? '&overview=1' : ''}${stepMs ? `&stepMs=${stepMs}` : ''}${protection.length ? `&protection=${encodeURIComponent(protection.join(','))}` : ''}`,
    { signal, retryReads: false },
  );
}
