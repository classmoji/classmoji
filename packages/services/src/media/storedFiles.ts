import { CopyObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { reportError } from '@classmoji/utils/error-report';
import { StorageNotConfiguredError } from '../content/utils/validateFile.ts';
import {
  deleteObjectsQuietly as deleteMediaObjectsQuietly,
  purgePrefix,
  verifiedSize,
} from './media.service.ts';
import { mediaBucket } from './mediaConfig.ts';
import { r2Client } from './r2Client.ts';

/**
 * Bytes Classmoji stores itself in the media bucket: hand-in files (keys:
 * `storedFileKeys.ts`).
 * Postgres keeps the references; this module only moves bytes, through the
 * media store's client and its delete helpers (`media.service.ts`). It imports
 * the AWS SDK, so it is reached through `import()` from the services that use
 * it (the render path must not load the SDK: `renderGraph.test.ts`).
 *
 * `isMediaConfigured()` (mediaConfig.ts) says whether there is a bucket. Every
 * function here throws `StorageNotConfiguredError` without one.
 */

function bucketClient() {
  const client = r2Client();
  const bucket = mediaBucket();
  if (!client || !bucket) throw new StorageNotConfiguredError();
  return { client, bucket };
}

/**
 * Write one object (overwriting: callers use fresh or content-addressed keys),
 * always as `application/octet-stream`: what a stored file is never comes from
 * the uploader, and every download names its own type.
 */
export async function putObject(key: string, bytes: Uint8Array): Promise<void> {
  const { client, bucket } = bucketClient();
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: bytes,
      ContentType: 'application/octet-stream',
      ContentLength: bytes.byteLength,
    })
  );
}

/**
 * A URL a browser may PUT one object to, for exactly `sizeBytes` and for
 * `ttlSeconds`: the length is signed, so a body of another size is refused by
 * the bucket. It cannot be revoked; whoever hands it out bounds what it can
 * write (a fresh key, a size cap) and never treats the object as final (see
 * `copyObject`).
 */
export async function signPutUrl(
  key: string,
  sizeBytes: number,
  ttlSeconds: number
): Promise<string> {
  const { client, bucket } = bucketClient();
  return getSignedUrl(
    client,
    new PutObjectCommand({ Bucket: bucket, Key: key, ContentLength: sizeBytes }),
    { expiresIn: ttlSeconds, signableHeaders: new Set(['content-length']) }
  );
}

/** The size of the object at `key`, or null when it is missing or could not be read. */
export async function objectSize(key: string): Promise<number | null> {
  const { client, bucket } = bucketClient();
  return verifiedSize(client, bucket, key);
}

/**
 * Copy one object inside the bucket, the copy stored as
 * `application/octet-stream` whatever type the source was put with. Throws
 * when there is no source.
 */
export async function copyObject(fromKey: string, toKey: string): Promise<void> {
  const { client, bucket } = bucketClient();
  await client.send(
    new CopyObjectCommand({
      Bucket: bucket,
      Key: toKey,
      CopySource: `${bucket}/${fromKey}`,
      MetadataDirective: 'REPLACE',
      ContentType: 'application/octet-stream',
    })
  );
}

const isMissing = (error: unknown) => {
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404;
};

/** One object's bytes, or null when there is none at the key. */
export async function getObjectBytes(key: string): Promise<Buffer | null> {
  const { client, bucket } = bucketClient();
  try {
    const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (!result.Body) return null;
    return Buffer.from(await result.Body.transformToByteArray());
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** One object as a stream with its length, or null when there is none at the key. */
export async function openObject(
  key: string
): Promise<{ body: ReadableStream<Uint8Array>; length: number | null } | null> {
  const { client, bucket } = bucketClient();
  try {
    const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (!result.Body) return null;
    return {
      body: result.Body.transformToWebStream() as ReadableStream<Uint8Array>,
      length: typeof result.ContentLength === 'number' ? result.ContentLength : null,
    };
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/**
 * Delete objects, best effort: media's `deleteObjectsQuietly` (one call per
 * key; the rest are still tried after a failure), each failure reported under
 * `surface` (the object stays until the classroom purge). Nothing to do
 * without a bucket.
 */
export async function deleteObjectsQuietly(
  keys: readonly string[],
  surface: string
): Promise<void> {
  if (keys.length === 0) return;
  const client = r2Client();
  const bucket = mediaBucket();
  if (!client || !bucket) return;
  await deleteMediaObjectsQuietly(client, bucket, [...keys], (_key, error) =>
    reportError(error, { surface })
  );
}

/**
 * Delete every object under `prefix` (media's `purgePrefix`). A listing that
 * fails, or any delete that fails, throws, so a caller deleting what the
 * prefix belongs to can stop and be retried.
 */
export async function deletePrefix(prefix: string): Promise<{ deleted: number }> {
  const { client, bucket } = bucketClient();
  const { deleted, failed } = await purgePrefix(client, bucket, prefix);
  if (failed.length > 0) {
    throw new Error(`Could not delete ${failed.length} stored file(s) under ${prefix}`);
  }
  return { deleted };
}
