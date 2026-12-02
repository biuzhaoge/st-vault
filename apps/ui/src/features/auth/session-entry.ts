import type { SessionInfo } from '@st-vault/api-schema';
import { ApiError, request } from '../../shared/lib/api';
import { claimOnOpen } from '../../shared/lib/workspace-client';

let attempted = false;
let opening: Promise<SessionInfo> | undefined;

async function read(): Promise<SessionInfo> {
  if (claimOnOpen() && !attempted) {
    // An ambiguous response can mean the handoff already committed. A retry only reads.
    attempted = true;
    try {
      return await request<SessionInfo>('/api/session/claim', {
        method: 'POST',
        operation: 'session',
      });
    } catch (cause) {
      if (!(
        cause instanceof ApiError &&
        cause.status === 401 &&
        cause.message !== 'session_replaced'
      ))
        throw cause;
    }
  }
  return request<SessionInfo>('/api/session');
}

export function readEntrySession(): Promise<SessionInfo> {
  // StrictMode mounts effects twice. Both must observe the same handshake.
  return (opening ??= read().finally(() => {
    opening = undefined;
  }));
}
