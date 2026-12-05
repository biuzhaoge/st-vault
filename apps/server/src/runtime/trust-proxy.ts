import type { FastifyServerOptions } from 'fastify';

export type TrustProxySetting = FastifyServerOptions['trustProxy'];

/**
 * Opt-in proxy trust. Only a deployment that terminates TLS or sits behind a known
 * reverse proxy may enable it: the trusted hop then supplies the client IP and protocol.
 * Accepts `true`, `loopback`/`linklocal`/`uniquelocal`, or a comma-separated hop list.
 * Anything else keeps Fastify's peer-address semantics.
 */
export function trustProxySetting(value = process.env.STV_TRUST_PROXY): TrustProxySetting {
  const text = value?.trim();
  if (!text || text === '0' || text === 'false') return undefined;
  if (text === 'true') return true;
  if (['loopback', 'linklocal', 'uniquelocal'].includes(text)) return text;
  const hops = text
    .split(',')
    .map((hop) => hop.trim())
    .filter(Boolean);
  return hops.length ? hops : undefined;
}
