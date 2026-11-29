/**
 * Sentry DSNs: the one this Worker forwards for, and the one an envelope names.
 *
 * A DSN is `{protocol}://{publicKey}@{host}[:{port}]/{path/}{projectId}`. Two
 * DSNs are the same project only when every part matches: protocol, host,
 * port, path, project id and public key. Comparing the strings alone would
 * also do, but parsing both means a DSN that is not a DSN is refused rather
 * than compared, and the upstream URL is built from OUR parsed DSN, never from
 * anything the request sent.
 */

export type Dsn = {
  protocol: 'http:' | 'https:';
  publicKey: string;
  /** Hostname, lowercased by URL parsing. */
  host: string;
  /** Empty for the scheme's default port. */
  port: string;
  /** Anything between the host and the project id, without slashes at the ends. */
  path: string;
  projectId: string;
};

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A host only reachable on this machine: the one place plain http is accepted. */
export const isLocalHost = (host: string): boolean =>
  LOCAL_HOSTS.has(host) || host.endsWith('.localhost');

/** Parse a DSN; null for anything that is not one. */
export function parseDsn(value: unknown): Dsn | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  // Browser DSNs carry a public key and no secret; a query or fragment has no
  // place in one.
  if (!url.username || url.password || url.search || url.hash) return null;
  const segments = url.pathname.split('/').filter(Boolean);
  const projectId = segments.pop();
  if (!projectId || !/^\d+$/.test(projectId)) return null;
  return {
    protocol: url.protocol,
    // As written (URL keeps it percent-encoded): compared, never decoded, so a
    // malformed escape cannot throw.
    publicKey: url.username,
    host: url.hostname,
    port: url.port,
    path: segments.join('/'),
    projectId,
  };
}

/**
 * The Worker's own DSN (the `SENTRY_DSN` secret), or null when it is unset or
 * unusable. Plain http is accepted for a local ingest only (tests and the local
 * end-to-end run); a deployed Worker with an http DSN for a real host answers
 * 503 rather than send envelopes in the clear.
 */
export function configuredDsn(value: unknown): Dsn | null {
  const dsn = parseDsn(value);
  if (!dsn) return null;
  if (dsn.protocol === 'http:' && !isLocalHost(dsn.host)) return null;
  return dsn;
}

/** Same project, same key, same ingest. */
export const sameDsn = (a: Dsn, b: Dsn): boolean =>
  a.protocol === b.protocol &&
  a.host === b.host &&
  a.port === b.port &&
  a.path === b.path &&
  a.projectId === b.projectId &&
  a.publicKey === b.publicKey;

/**
 * Where an envelope for this DSN goes: the shape the SDK's own tunnel
 * forwarder posts to (`getEnvelopeEndpointWithUrlEncodedAuth` in
 * `@sentry/core`), `/api/{projectId}/envelope/` with the key as query auth.
 */
export function ingestUrl(dsn: Dsn): string {
  const port = dsn.port ? `:${dsn.port}` : '';
  const path = dsn.path ? `/${dsn.path}` : '';
  const auth = new URLSearchParams({ sentry_version: '7', sentry_key: dsn.publicKey });
  return `${dsn.protocol}//${dsn.host}${port}${path}/api/${dsn.projectId}/envelope/?${auth}`;
}
