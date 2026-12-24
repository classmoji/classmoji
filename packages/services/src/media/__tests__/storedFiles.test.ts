/**
 * The S3 half of hand-in files (`storedFiles.ts`),
 * against a mocked client: which commands go out with which keys, a missing
 * object answering null, a failed delete reported and the rest still tried, a
 * prefix delete that fails throwing, and no bucket refusing with the readable
 * message. `MEDIA_R2_ENDPOINT` points the client at an S3-compatible store.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => ({
  commands: [] as Array<{ name: string; input: any }>,
  fail: new Set<string>(),
}));
const clientConfig = vi.hoisted(() => ({ last: null as any }));

vi.mock('@aws-sdk/client-s3', async importOriginal => {
  const command = (name: string) =>
    class {
      readonly __name = name;
      constructor(public input: Record<string, unknown>) {}
    };
  const store = new Map<string, Uint8Array>();
  return {
    ...(await importOriginal<object>()),
    S3Client: class {
      constructor(config: unknown) {
        clientConfig.last = config;
      }
      async send(cmd: { __name: string; input: any }) {
        sent.commands.push({ name: cmd.__name, input: cmd.input });
        if (sent.fail.has(cmd.input.Key)) throw new Error('r2 down');
        if (cmd.__name === 'PutObject') store.set(cmd.input.Key, cmd.input.Body);
        if (cmd.__name === 'GetObject') {
          const body = store.get(cmd.input.Key);
          if (!body) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
          return {
            ContentLength: body.byteLength,
            Body: {
              transformToByteArray: async () => body,
              transformToWebStream: () => new Blob([new Uint8Array(body)]).stream(),
            },
          };
        }
        if (cmd.__name === 'DeleteObject') store.delete(cmd.input.Key);
        if (cmd.__name === 'ListObjectsV2') {
          return {
            Contents: [...store.keys()]
              .filter(key => key.startsWith(cmd.input.Prefix))
              .map(Key => ({ Key })),
          };
        }
        return {};
      }
    },
    PutObjectCommand: command('PutObject'),
    GetObjectCommand: command('GetObject'),
    DeleteObjectCommand: command('DeleteObject'),
    ListObjectsV2Command: command('ListObjectsV2'),
  };
});

const report = vi.hoisted(() => vi.fn());
vi.mock('@classmoji/utils/error-report', () => ({ reportError: report }));

const env = {
  MEDIA_R2_ACCOUNT_ID: 'acct',
  MEDIA_R2_ACCESS_KEY_ID: 'key',
  MEDIA_R2_SECRET_ACCESS_KEY: 'secret',
  MEDIA_R2_BUCKET: 'bucket',
};

describe('stored files (the S3 half)', () => {
  beforeEach(async () => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    vi.stubEnv('MEDIA_R2_ENDPOINT', '');
    sent.commands.length = 0;
    sent.fail.clear();
    report.mockReset();
    (await import('../r2Client.ts')).resetR2Client();
  });
  afterEach(() => vi.unstubAllEnvs());

  it('puts, reads and streams an object, and answers null for a missing one', async () => {
    const files = await import('../storedFiles.ts');
    await files.putObject('h/a/b/c', new Uint8Array([1, 2, 3]));
    // Always octet-stream: what a stored file is never comes from the uploader.
    expect(sent.commands[0]).toMatchObject({
      name: 'PutObject',
      input: {
        Bucket: 'bucket',
        Key: 'h/a/b/c',
        ContentType: 'application/octet-stream',
        ContentLength: 3,
      },
    });
    expect([...(await files.getObjectBytes('h/a/b/c'))!]).toEqual([1, 2, 3]);
    const opened = await files.openObject('h/a/b/c');
    expect(opened!.length).toBe(3);
    expect([...new Uint8Array(await new Response(opened!.body).arrayBuffer())]).toEqual([1, 2, 3]);
    expect(await files.getObjectBytes('h/a/b/none')).toBeNull();
    expect(await files.openObject('h/a/b/none')).toBeNull();
  });

  it('deletes each key on its own, reporting a failure and trying the rest', async () => {
    const files = await import('../storedFiles.ts');
    sent.fail.add('k2');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await files.deleteObjectsQuietly(['k1', 'k2', 'k3'], 'test.delete');
    expect(sent.commands.map(c => c.input.Key)).toEqual(['k1', 'k2', 'k3']);
    expect(report).toHaveBeenCalledExactlyOnceWith(expect.any(Error), {
      surface: 'test.delete',
    });
  });

  it('deletes a prefix, and throws when a delete under it fails', async () => {
    const files = await import('../storedFiles.ts');
    await files.putObject('n/c1/blobs/1', new Uint8Array([1]));
    await files.putObject('n/c1/blobs/2', new Uint8Array([2]));
    await files.putObject('n/c2/blobs/3', new Uint8Array([3]));
    expect(await files.deletePrefix('n/c1/')).toEqual({ deleted: 2 });
    expect(await files.getObjectBytes('n/c2/blobs/3')).not.toBeNull();

    await files.putObject('n/c3/blobs/4', new Uint8Array([4]));
    sent.fail.add('n/c3/blobs/4');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(files.deletePrefix('n/c3/')).rejects.toThrow(/Could not delete 1/);
  });

  it('refuses with the readable message when there is no bucket', async () => {
    vi.stubEnv('MEDIA_R2_BUCKET', '');
    const files = await import('../storedFiles.ts');
    await expect(files.putObject('k', new Uint8Array([1]))).rejects.toMatchObject({
      code: 'storage_not_configured',
      status: 503,
      message: 'File uploads are not set up on this server.',
    });
    // A quiet delete has nothing to do.
    await files.deleteObjectsQuietly(['a', 'b'], 'test.delete');
    expect(sent.commands).toEqual([]);
  });

  it('uses R2’s host by default, and MEDIA_R2_ENDPOINT path-style when set', async () => {
    const { r2Client, resetR2Client } = await import('../r2Client.ts');
    r2Client();
    expect(clientConfig.last).toMatchObject({ endpoint: 'https://acct.r2.cloudflarestorage.com' });
    expect(clientConfig.last.forcePathStyle).toBeUndefined();

    vi.stubEnv('MEDIA_R2_ENDPOINT', 'http://localhost:9100');
    resetR2Client();
    r2Client();
    expect(clientConfig.last).toMatchObject({
      endpoint: 'http://localhost:9100',
      forcePathStyle: true,
    });
  });
});
