/**
 * Reading an envelope: the body under a byte cap, and its first line.
 *
 * An envelope is newline-delimited: a JSON header line, then item headers and
 * payloads. Only the header is read here (it names the DSN); the rest is
 * forwarded as it came, byte for byte.
 */

/**
 * The largest body accepted, in bytes.
 *
 * Sentry's ingest takes at most 1 MiB per event, transaction or span item
 * (develop.sentry.dev, "Envelopes: Size Limits"); a larger item is dropped
 * there anyway. The browser SDK sends one item per envelope for errors and
 * spans: an error with its breadcrumbs is a few KiB to a few tens of KiB, but a
 * span envelope holds every span of one trace that finished in the SDK's
 * five-second buffer window (`SpanBuffer` in `@sentry/core`: up to 1000 spans
 * or 5 MB before it flushes early), and a page load with a hundred resources
 * already passes 200 KiB, since every streamed span repeats its attributes.
 * So the cap is that 1 MiB item plus 64 KiB for the envelope and item
 * headers: everything Sentry would accept, and nothing it would not.
 */
export const MAX_BODY_BYTES = 1024 * 1024 + 64 * 1024;

/** The longest envelope header line looked for (the SDK's own tunnel uses 64 KiB). */
export const MAX_HEADER_BYTES = 64 * 1024;

export type CappedBody = { ok: true; bytes: Uint8Array } | { ok: false; reason: 'too-large' };

/**
 * The body, if it fits in `max` bytes. A declared length over the cap is
 * refused before anything is read; a missing or wrong length cannot get more
 * through, because the read itself stops (and cancels the stream) at the cap.
 */
export async function readCappedBody(request: Request, max = MAX_BODY_BYTES): Promise<CappedBody> {
  const declared = request.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared) > max) {
    return { ok: false, reason: 'too-large' };
  }
  const body = request.body;
  if (!body) return { ok: true, bytes: new Uint8Array(0) };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return { ok: false, reason: 'too-large' };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

const NEWLINE = 0x0a;

/**
 * The envelope header (the first line, parsed), or null when the body is not
 * an envelope: empty, a first line over `MAX_HEADER_BYTES`, not JSON, or not a
 * JSON object.
 */
export function envelopeHeader(bytes: Uint8Array): Record<string, unknown> | null {
  if (bytes.byteLength === 0) return null;
  const newline = bytes.indexOf(NEWLINE);
  const end = newline === -1 ? bytes.byteLength : newline;
  if (end > MAX_HEADER_BYTES) return null;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
      bytes.subarray(0, end)
    );
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}
