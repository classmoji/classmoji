import { UploadTooLargeError, readLimitedBody } from '@classmoji/utils/upload-limit';

/**
 * A request's JSON object, read only while it stays within `maxBytes`:
 * `too_large` past it, null for a missing body or anything but an object.
 */
export async function readLimitedJson(
  request: Request,
  maxBytes: number
): Promise<Record<string, unknown> | 'too_large' | null> {
  if (!request.body) return null;
  try {
    const bytes = await readLimitedBody(request.body, maxBytes);
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch (error: unknown) {
    return error instanceof UploadTooLargeError ? 'too_large' : null;
  }
}
