import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

const uuid = z.string().uuid();
const clients = new WeakMap<FastifyRequest, string | undefined>();

/** Remove the transport parameter before strict route-specific query validation. */
export function requestClient(request: FastifyRequest): string | undefined {
  if (clients.has(request)) return clients.get(request);
  const query = request.query as Record<string, unknown> | undefined;
  const queryId = query?.stvClient;
  if (query && 'stvClient' in query) delete query.stvClient;
  const header = request.headers['x-stv-client'];
  // A query string can identify a native media GET, never authorize a mutation.
  const id =
    queryId === undefined || !['GET', 'HEAD'].includes(request.method)
      ? uuid.optional().parse(header)
      : uuid.parse(header === undefined || header === queryId ? queryId : null);
  clients.set(request, id);
  return id;
}

/** Called only for same-origin resource paths emitted by the server. */
export function clientUrl(url: string, clientId?: string): string {
  return clientId
    ? `${url}${url.includes('?') ? '&' : '?'}stvClient=${encodeURIComponent(clientId)}`
    : url;
}
