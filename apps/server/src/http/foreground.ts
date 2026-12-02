import type { FastifyRequest } from 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    clientLease: { id: string; signal: AbortSignal } | null;
  }
}

export function foregroundSignal(request: FastifyRequest, local: AbortSignal): AbortSignal {
  return request.clientLease ? AbortSignal.any([local, request.clientLease.signal]) : local;
}
