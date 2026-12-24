import { createHash } from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ReportContext } from '@classmoji/utils/error-report';

/**
 * POST /api/webhooks/gitlab/:webhookId takes project hooks from a school's own
 * Gitlab. The route's own part: find the Gitlab the address names, cap the
 * body, check the delivery against that Gitlab's credentials (the real check,
 * with real signatures), drop events nothing reads, note the first signed
 * delivery, store the fields the handlers read once and within the Gitlab's
 * budget, and start the task. The services and the task are mocked. Most of this is
 * about what the route refuses, and that it refuses before storing anything.
 */

const mocks = vi.hoisted(() => ({
  trigger: vi.fn(),
  findWebhookReceiver: vi.fn(),
  noteSignedDelivery: vi.fn(),
  accept: vi.fn(),
  markDispatched: vi.fn(),
}));

vi.mock('@classmoji/tasks', () => ({
  default: {
    gitlabInstanceWebhookTask: { trigger: (...a: unknown[]) => mocks.trigger(...a) },
    inboundEventRunKey: (id: string) => `inbound-event:${id}`,
  },
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    gitlabInstance: {
      findWebhookReceiver: (...a: unknown[]) => mocks.findWebhookReceiver(...a),
      noteSignedDelivery: (...a: unknown[]) => mocks.noteSignedDelivery(...a),
    },
    inboundEvent: {
      accept: (...a: unknown[]) => mocks.accept(...a),
      markDispatched: (...a: unknown[]) => mocks.markDispatched(...a),
    },
  },
}));

const { setErrorReporter } = await import('@classmoji/utils/error-report');
const { signDelivery, SIGNATURE_TOLERANCE_SECONDS } =
  await import('@classmoji/services/gitlab-webhook-check');
const { action, loader, MAX_BODY_BYTES } = await import('../route.ts');

const WEBHOOK_ID = 'wh_3f9c2b';
const INSTANCE_ID = 'gitlab-instance-1';
const EVENT_ID = 'event-1';
const HOOK_TOKEN = 'hook-secret-token';
const SIGNING_TOKEN = `whsec_${Buffer.from('a-signing-key-of-32-bytes-long!!').toString('base64')}`;
const OTHER_SIGNING_TOKEN = `whsec_${Buffer.from('some-other-gitlab-signing-key!!!').toString('base64')}`;
const DELIVERY_ID = 'd1f0c0de-0000-4000-8000-000000000001';
const URL = `http://localhost/api/webhooks/gitlab/${WEBHOOK_ID}`;

const receiver = (over: Record<string, unknown> = {}) => ({
  instanceId: INSTANCE_ID,
  token: HOOK_TOKEN,
  signingToken: SIGNING_TOKEN,
  signaturesRequired: false,
  signedDeliverySeen: true,
  ...over,
});

const PUSH = { object_kind: 'push', ref: 'refs/heads/main', project: { id: 7 } };
/** What is stored of `PUSH`: the fields the handlers read, and no others. */
const STORED_PUSH = {
  object_kind: 'push',
  ref: 'refs/heads/main',
  commits: [],
  project: { id: 7 },
  object_attributes: { closed_at: null },
};
const issue = (act: unknown) => ({ object_kind: 'issue', object_attributes: { action: act } });
const storedIssue = (act: unknown) => ({
  object_kind: 'issue',
  commits: [],
  project: {},
  object_attributes: { action: act, closed_at: null },
});
/** The Gitlab's budget, as the route hands it to the service. */
const BUDGET = { max: 1200, since: expect.any(Date) };

/** A push hook as Gitlab sends it, with everything the handlers do not read. */
const FULL_PUSH = {
  object_kind: 'push',
  event_name: 'push',
  before: '0'.repeat(40),
  after: 'a'.repeat(40),
  ref: 'refs/heads/main',
  checkout_sha: 'a'.repeat(40),
  message: 'a push message',
  user_id: 4,
  user_name: 'Alice Liddell',
  user_username: 'alice',
  user_email: 'alice@school.test',
  user_avatar: 'https://gitlab.school.test/avatar/4.png',
  project_id: 7,
  project: {
    id: 7,
    name: 'hw1-alice',
    description: 'Homework of Alice Liddell',
    web_url: 'https://gitlab.school.test/cs10/hw1-alice',
    git_ssh_url: 'git@gitlab.school.test:cs10/hw1-alice.git',
    namespace: 'cs10',
    path_with_namespace: 'cs10/hw1-alice',
    default_branch: 'main',
  },
  commits: [
    {
      id: 'a'.repeat(40),
      message: 'fix the secret thing',
      title: 'fix the secret thing',
      timestamp: '2026-01-01T00:00:00Z',
      url: 'https://gitlab.school.test/cs10/hw1-alice/-/commit/aaa',
      author: { name: 'Alice Liddell', email: 'alice@school.test' },
      added: ['src/new.ts'],
      modified: ['README.md', 7, null],
      removed: [],
    },
  ],
  total_commits_count: 1,
  repository: { name: 'hw1-alice', url: 'git@gitlab.school.test:cs10/hw1-alice.git' },
};
const FULL_ISSUE = {
  object_kind: 'issue',
  event_type: 'issue',
  user: { id: 4, name: 'Alice Liddell', username: 'alice', email: 'alice@school.test' },
  project: {
    id: 7,
    name: 'hw1-alice',
    web_url: 'https://gitlab.school.test/cs10/hw1-alice',
    path_with_namespace: 'cs10/hw1-alice',
    default_branch: 'main',
  },
  object_attributes: {
    id: 301,
    iid: 3,
    title: 'Part two is unfinished',
    description: 'A private note about the student',
    state: 'closed',
    action: 'close',
    closed_at: '2026-01-01 00:00:00 UTC',
    url: 'https://gitlab.school.test/cs10/hw1-alice/-/issues/3',
  },
  assignees: [{ name: 'Alice Liddell', username: 'alice' }],
  labels: [{ title: 'late' }],
  changes: { description: { previous: 'old text', current: 'A private note about the student' } },
};

type Args = Parameters<typeof action>[0];
const call = (request: Request, params: { webhookId?: string } = { webhookId: WEBHOOK_ID }) =>
  action({ request, params } as unknown as Args) as Promise<Response>;

const text = (body: unknown) => (typeof body === 'string' ? body : JSON.stringify(body));
const seconds = (date = new Date()) => String(Math.floor(date.getTime() / 1000));

/** An unsigned delivery, as a Gitlab before 19.1 sends it: the hook's token only. */
const withToken = (
  body: unknown = PUSH,
  { event = 'Push Hook', token = HOOK_TOKEN, headers = {} as Record<string, string> } = {}
) =>
  new Request(URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Gitlab-Event': event,
      'X-Gitlab-Token': token,
      ...headers,
    },
    body: text(body),
  });

/** A signed delivery, as Gitlab 19.1 and later sends it. */
const signed = (
  body: unknown = PUSH,
  {
    event = 'Push Hook',
    id = DELIVERY_ID,
    timestamp = seconds(),
    signingToken = SIGNING_TOKEN,
    signature = undefined as string | undefined,
    headers = {} as Record<string, string>,
  } = {}
) => {
  const raw = new TextEncoder().encode(text(body));
  return new Request(URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Gitlab-Event': event,
      'webhook-id': id,
      'webhook-timestamp': timestamp,
      'webhook-signature': signature ?? `v1,${signDelivery(signingToken, id, timestamp, raw)}`,
      ...headers,
    },
    body: raw,
  });
};

/** A body sent in chunks with no Content-Length, `bytes` long in total. */
const chunked = (bytes: number, chunk = 64 * 1024) => {
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= bytes) return controller.close();
      const size = Math.min(chunk, bytes - sent);
      sent += size;
      controller.enqueue(new Uint8Array(size).fill(0x20));
    },
  });
  const request = new Request(URL, {
    method: 'POST',
    headers: { 'X-Gitlab-Event': 'Push Hook', 'X-Gitlab-Token': HOOK_TOKEN },
    body: stream,
    duplex: 'half',
  } as RequestInit);
  return { request, sent: () => sent };
};

const capture = vi.fn<(error: unknown, context: ReportContext) => void>();

const expectNothingStored = () => {
  expect(mocks.noteSignedDelivery).not.toHaveBeenCalled();
  expect(mocks.accept).not.toHaveBeenCalled();
  expect(mocks.trigger).not.toHaveBeenCalled();
  expect(mocks.markDispatched).not.toHaveBeenCalled();
};

describe('POST /api/webhooks/gitlab/:webhookId', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.trigger.mockReset().mockResolvedValue({ id: 'run-1' });
    mocks.findWebhookReceiver.mockReset().mockResolvedValue(receiver());
    mocks.noteSignedDelivery.mockReset().mockResolvedValue(undefined);
    mocks.accept.mockReset().mockResolvedValue({ id: EVENT_ID, duplicate: false });
    mocks.markDispatched.mockReset().mockResolvedValue(undefined);
    setErrorReporter({ capture, flush: async () => true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    setErrorReporter(null);
  });

  describe('an accepted delivery', () => {
    it('stores a signed push under its Gitlab and starts the task', async () => {
      const response = await call(signed());
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ accepted: true });

      expect(mocks.findWebhookReceiver).toHaveBeenCalledExactlyOnceWith(WEBHOOK_ID);
      expect(mocks.accept).toHaveBeenCalledExactlyOnceWith(
        {
          source: 'gitlab',
          scopeId: INSTANCE_ID,
          dedupKey: DELIVERY_ID,
          event: 'Push Hook',
          payload: STORED_PUSH,
        },
        BUDGET
      );
      expect(mocks.trigger).toHaveBeenCalledExactlyOnceWith(
        { eventId: EVENT_ID },
        { idempotencyKey: `inbound-event:${EVENT_ID}`, idempotencyKeyTTL: '24h' }
      );
      expect(mocks.markDispatched).toHaveBeenCalledExactlyOnceWith(EVENT_ID);
      // Stored, then started, then marked.
      expect(mocks.accept.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.trigger.mock.invocationCallOrder[0]
      );
      expect(mocks.trigger.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.markDispatched.mock.invocationCallOrder[0]
      );
      expect(capture).not.toHaveBeenCalled();
    });

    it('takes an unsigned delivery with the right token from a Gitlab that need not sign', async () => {
      const response = await call(withToken());
      expect(response.status).toBe(200);
      expect(mocks.accept).toHaveBeenCalledOnce();
      expect(mocks.trigger).toHaveBeenCalledOnce();
    });

    it('takes a signed delivery from a Gitlab that must sign', async () => {
      mocks.findWebhookReceiver.mockResolvedValue(receiver({ signaturesRequired: true }));
      expect((await call(signed())).status).toBe(200);
      expect(mocks.accept).toHaveBeenCalledOnce();
    });

    it('takes a signature that is one of several in the header', async () => {
      const raw = new TextEncoder().encode(text(PUSH));
      const timestamp = seconds();
      const good = signDelivery(SIGNING_TOKEN, DELIVERY_ID, timestamp, raw);
      const old = signDelivery(OTHER_SIGNING_TOKEN, DELIVERY_ID, timestamp, raw);
      const response = await call(signed(PUSH, { timestamp, signature: `v1,${old} v1,${good}` }));
      expect(response.status).toBe(200);
    });

    it.each([['close'], ['reopen']])('stores an issue hook whose action is %s', async act => {
      const response = await call(signed(issue(act), { event: 'Issue Hook' }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ accepted: true });
      expect(mocks.accept).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          source: 'gitlab',
          event: 'Issue Hook',
          payload: storedIssue(act),
        }),
        BUDGET
      );
      expect(mocks.trigger).toHaveBeenCalledOnce();
    });

    it('needs no Origin header, and ignores one: the caller is a Gitlab server', async () => {
      expect((await call(signed())).status).toBe(200);
      expect(
        (await call(signed(PUSH, { headers: { Origin: 'https://gitlab.school.test' } }))).status
      ).toBe(200);
      expect(mocks.accept).toHaveBeenCalledTimes(2);
    });

    it('answers no-store JSON', async () => {
      const response = await call(signed());
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('Content-Type')).toBe('application/json');
    });
  });

  describe('what it stores of a delivery', () => {
    const stored = () => mocks.accept.mock.calls[0][0].payload;

    it('keeps of a push only the fields the handlers read', async () => {
      expect((await call(signed(FULL_PUSH))).status).toBe(200);
      expect(stored()).toEqual({
        object_kind: 'push',
        ref: 'refs/heads/main',
        before: '0'.repeat(40),
        after: 'a'.repeat(40),
        total_commits_count: 1,
        commits: [
          {
            added: ['src/new.ts'],
            // Paths only: anything else in the list is dropped.
            modified: ['README.md'],
            removed: [],
            author: { email: 'alice@school.test' },
          },
        ],
        project: {
          id: 7,
          default_branch: 'main',
          path_with_namespace: 'cs10/hw1-alice',
          web_url: 'https://gitlab.school.test/cs10/hw1-alice',
        },
        object_attributes: { closed_at: null },
      });
    });

    it('stores no commit message, and no name of who pushed or wrote a commit', async () => {
      await call(signed(FULL_PUSH));
      const text = JSON.stringify(mocks.accept.mock.calls[0]);
      for (const absent of [
        'fix the secret thing',
        'a push message',
        'Alice Liddell',
        'user_name',
        'user_username',
        'user_email',
        'user_avatar',
        'Homework of',
        'git_ssh_url',
        'repository',
        'timestamp',
      ]) {
        expect(text).not.toContain(absent);
      }
      expect(stored().commits[0]).not.toHaveProperty('message');
      expect(stored().commits[0]).not.toHaveProperty('id');
      expect(stored().commits[0].author).toEqual({ email: 'alice@school.test' });
    });

    it('keeps of an issue hook its id, action and closing time, not its title or description', async () => {
      expect((await call(signed(FULL_ISSUE, { event: 'Issue Hook' }))).status).toBe(200);
      expect(stored()).toEqual({
        object_kind: 'issue',
        commits: [],
        project: {
          id: 7,
          default_branch: 'main',
          path_with_namespace: 'cs10/hw1-alice',
          web_url: 'https://gitlab.school.test/cs10/hw1-alice',
        },
        object_attributes: { id: 301, action: 'close', closed_at: '2026-01-01 00:00:00 UTC' },
      });
      const text = JSON.stringify(mocks.accept.mock.calls[0]);
      for (const absent of [
        'Part two is unfinished',
        'A private note about the student',
        'old text',
        'Alice Liddell',
        'assignees',
        'labels',
        'late',
      ]) {
        expect(text).not.toContain(absent);
      }
    });

    it('stores nothing of a field whose type is not the one a handler reads', async () => {
      await call(
        signed({
          object_kind: 'push',
          ref: ['refs/heads/main'],
          before: 7,
          total_commits_count: '3',
          commits: [null, 'x', { added: 'src/a.ts', author: 'Alice Liddell' }],
          project: { id: '7', default_branch: { name: 'main' }, web_url: 9 },
          object_attributes: 'none',
        })
      );
      expect(stored()).toEqual({
        object_kind: 'push',
        commits: [
          { added: [], modified: [], removed: [], author: {} },
          { added: [], modified: [], removed: [], author: {} },
          { added: [], modified: [], removed: [], author: {} },
        ],
        project: {},
        object_attributes: { closed_at: null },
      });
    });

    it('stores a push whose `commits` is not a list as one with no commits', async () => {
      await call(signed({ ...PUSH, commits: { 0: { message: 'hidden' } } }));
      expect(stored()).toEqual(STORED_PUSH);
    });

    it('still keys a delivery with no id by a hash of the whole body, not of what it stores', async () => {
      const a = JSON.stringify({ ...FULL_PUSH, user_name: 'Alice Liddell' });
      const b = JSON.stringify({ ...FULL_PUSH, user_name: 'Bob' });
      await call(withToken(a));
      await call(withToken(b));
      const [first, second] = mocks.accept.mock.calls.map(([input]) => input);
      expect(first.dedupKey).toBe(createHash('sha256').update(a).digest('hex'));
      expect(second.dedupKey).not.toBe(first.dedupKey);
      expect(second.payload).toEqual(first.payload);
    });
  });

  describe('a Gitlab over its budget', () => {
    it('answers 429 with Retry-After, and starts nothing', async () => {
      mocks.accept.mockResolvedValue({ limited: true });
      const response = await call(signed());
      expect(response.status).toBe(429);
      expect(response.headers.get('Retry-After')).toBe('60');
      expect(response.headers.get('Content-Type')).toBe('application/json');
      expect(await response.json()).toEqual({ error: 'too many deliveries' });
      expect(mocks.accept).toHaveBeenCalledOnce();
      expect(mocks.trigger).not.toHaveBeenCalled();
      expect(mocks.markDispatched).not.toHaveBeenCalled();
      expect(capture).not.toHaveBeenCalled();
    });

    it('hands the service a budget of 1200 deliveries of this Gitlab since a minute ago, not a strict one', async () => {
      vi.useFakeTimers();
      const now = new Date('2026-01-01T00:00:00Z');
      vi.setSystemTime(now);
      await call(signed());
      expect(mocks.accept).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ source: 'gitlab', scopeId: INSTANCE_ID }),
        { max: 1200, since: new Date(now.getTime() - 60_000) }
      );
      // Gitlab does not redeliver: a delivery is never refused for arriving
      // beside another one, so no lock per Gitlab.
      expect(mocks.accept.mock.calls[0][1]).not.toHaveProperty('strict');
    });

    it('does not spend the budget on a delivery it refuses or ignores', async () => {
      await call(withToken(PUSH, { token: 'guess' }));
      await call(signed({ object_kind: 'pipeline' }, { event: 'Pipeline Hook' }));
      expect(mocks.accept).not.toHaveBeenCalled();
    });
  });

  describe('the first signed delivery of a Gitlab', () => {
    it('is noted, before the delivery is stored', async () => {
      mocks.findWebhookReceiver.mockResolvedValue(receiver({ signedDeliverySeen: false }));
      expect((await call(signed())).status).toBe(200);
      expect(mocks.noteSignedDelivery).toHaveBeenCalledExactlyOnceWith(INSTANCE_ID);
      expect(mocks.noteSignedDelivery.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.accept.mock.invocationCallOrder[0]
      );
      expect(mocks.trigger).toHaveBeenCalledOnce();
    });

    it('is not noted again once one was seen', async () => {
      expect((await call(signed())).status).toBe(200);
      expect(mocks.noteSignedDelivery).not.toHaveBeenCalled();
    });

    it('is not noted for an unsigned delivery: a token proves nothing about signing', async () => {
      mocks.findWebhookReceiver.mockResolvedValue(receiver({ signedDeliverySeen: false }));
      expect((await call(withToken())).status).toBe(200);
      expect(mocks.noteSignedDelivery).not.toHaveBeenCalled();
      expect(mocks.accept).toHaveBeenCalledOnce();
    });

    it.each([
      [
        'a wrong signature',
        () =>
          signed(PUSH, {
            signingToken: OTHER_SIGNING_TOKEN,
            headers: { 'X-Gitlab-Token': HOOK_TOKEN },
          }),
      ],
      ['a signature too old', () => signed(PUSH, { timestamp: seconds(new Date(0)) })],
    ])('is not noted for %s', async (_label, request) => {
      mocks.findWebhookReceiver.mockResolvedValue(receiver({ signedDeliverySeen: false }));
      expect((await call(request())).status).toBe(401);
      expect(mocks.noteSignedDelivery).not.toHaveBeenCalled();
    });

    it('is noted for a redelivery and for a delivery over the budget too', async () => {
      mocks.findWebhookReceiver.mockResolvedValue(receiver({ signedDeliverySeen: false }));
      mocks.accept.mockResolvedValueOnce({ id: EVENT_ID, duplicate: true });
      mocks.accept.mockResolvedValueOnce({ limited: true });
      expect((await call(signed())).status).toBe(200);
      expect((await call(signed())).status).toBe(429);
      expect(mocks.noteSignedDelivery).toHaveBeenCalledTimes(2);
    });
  });

  describe('which delivery it is', () => {
    it("uses Gitlab's webhook-id, before an Idempotency-Key", async () => {
      await call(
        withToken(PUSH, { headers: { 'webhook-id': 'wid-1', 'Idempotency-Key': 'ik-1' } })
      );
      expect(mocks.accept.mock.calls[0][0].dedupKey).toBe('wid-1');
    });

    it('uses the Idempotency-Key of a Gitlab that sends no webhook-id', async () => {
      await call(withToken(PUSH, { headers: { 'Idempotency-Key': 'ik-1' } }));
      expect(mocks.accept.mock.calls[0][0].dedupKey).toBe('ik-1');
    });

    it('uses a hash of the body for a Gitlab that sends neither', async () => {
      const body = JSON.stringify(PUSH);
      await call(withToken(body));
      expect(mocks.accept.mock.calls[0][0].dedupKey).toBe(
        createHash('sha256').update(body).digest('hex')
      );

      // The same bytes again are the same delivery; other bytes are another.
      await call(withToken(body));
      await call(withToken({ ...PUSH, ref: 'refs/heads/dev' }));
      const keys = mocks.accept.mock.calls.map(([input]) => input.dedupKey);
      expect(keys[1]).toBe(keys[0]);
      expect(keys[2]).not.toBe(keys[0]);
    });

    it('uses a hash of the body when the id sent is too long to be one', async () => {
      const body = JSON.stringify(PUSH);
      await call(withToken(body, { headers: { 'Idempotency-Key': 'k'.repeat(201) } }));
      expect(mocks.accept.mock.calls[0][0].dedupKey).toBe(
        createHash('sha256').update(body).digest('hex')
      );
    });

    it('answers 200 to a redelivery and starts nothing', async () => {
      mocks.accept.mockResolvedValue({ id: EVENT_ID, duplicate: true });
      const response = await call(signed());
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ accepted: true, duplicate: true });
      expect(mocks.accept).toHaveBeenCalledOnce();
      expect(mocks.trigger).not.toHaveBeenCalled();
      expect(mocks.markDispatched).not.toHaveBeenCalled();
      expect(capture).not.toHaveBeenCalled();
    });
  });

  describe('a task that cannot be started', () => {
    it('still answers 200, reports it, and leaves the row undispatched', async () => {
      const down = new Error('trigger down');
      mocks.trigger.mockRejectedValueOnce(down);
      const response = await call(signed());
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ accepted: true });
      expect(mocks.accept).toHaveBeenCalledOnce();
      expect(mocks.markDispatched).not.toHaveBeenCalled();
      expect(capture).toHaveBeenCalledOnce();
      expect(capture.mock.calls[0][0]).toBe(down);
      expect(capture.mock.calls[0][1]).toMatchObject({
        surface: 'gitlab_webhook.dispatch',
        tags: { inbound_event_id: EVENT_ID },
      });
    });

    it('still answers 200, and reports it, when the started row cannot be marked', async () => {
      mocks.markDispatched.mockRejectedValueOnce(new Error('db down'));
      const response = await call(signed());
      expect(response.status).toBe(200);
      expect(mocks.trigger).toHaveBeenCalledOnce();
      expect(capture).toHaveBeenCalledOnce();
      expect(capture.mock.calls[0][1]).toMatchObject({ surface: 'gitlab_webhook.dispatch' });
    });
  });

  describe('events nothing reads', () => {
    it.each([
      ['a merge request hook', 'Merge Request Hook', { object_kind: 'merge_request' }],
      ['a pipeline hook', 'Pipeline Hook', { object_kind: 'pipeline' }],
      ['a tag push', 'Tag Push Hook', { object_kind: 'tag_push' }],
      ['an issue that was opened', 'Issue Hook', issue('open')],
      ['an issue that was updated', 'Issue Hook', issue('update')],
      ['an issue hook with no action', 'Issue Hook', { object_kind: 'issue' }],
      ['an issue hook whose action is not a string', 'Issue Hook', issue(['close'])],
      ['a confidential issue hook', 'Confidential Issue Hook', issue('close')],
      ['an event name in another case', 'push hook', PUSH],
    ])('answers 200 to %s and stores nothing', async (_label, event, body) => {
      const response = await call(signed(body, { event }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ignored: true });
      expectNothingStored();
    });

    it('ignores a delivery that names no event', async () => {
      const request = withToken();
      request.headers.delete('X-Gitlab-Event');
      const response = await call(request);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ignored: true });
      expectNothingStored();
    });

    it.each([
      ['null', 'null'],
      ['a number', '7'],
      ['a string', '"push"'],
    ])('ignores a push whose body is %s', async (_label, body) => {
      const response = await call(signed(body));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ignored: true });
      expectNothingStored();
    });

    it('still checks who sent an event it would ignore', async () => {
      const response = await call(
        withToken({ object_kind: 'pipeline' }, { event: 'Pipeline Hook', token: 'guess' })
      );
      expect(response.status).toBe(401);
      expectNothingStored();
    });
  });

  describe('a delivery it cannot trust', () => {
    const refused = async (request: Request) => {
      const response = await call(request);
      expect(response.status).toBe(401);
      // Not which check failed.
      expect(await response.json()).toEqual({ error: 'unauthorized' });
      expectNothingStored();
    };

    it('refuses a wrong token', async () => {
      await refused(withToken(PUSH, { token: 'not-the-token' }));
    });

    it('refuses a missing token', async () => {
      const request = withToken();
      request.headers.delete('X-Gitlab-Token');
      await refused(request);
    });

    it("refuses another Gitlab's token", async () => {
      mocks.findWebhookReceiver.mockResolvedValue(receiver({ token: 'the-other-gitlabs-token' }));
      await refused(withToken());
    });

    it('refuses a wrong signature, even with the right token', async () => {
      await refused(
        signed(PUSH, {
          signingToken: OTHER_SIGNING_TOKEN,
          headers: { 'X-Gitlab-Token': HOOK_TOKEN },
        })
      );
    });

    it('refuses a signature made for another body', async () => {
      const timestamp = seconds();
      const other = new TextEncoder().encode(JSON.stringify({ ...PUSH, ref: 'refs/heads/dev' }));
      await refused(
        signed(PUSH, {
          timestamp,
          signature: `v1,${signDelivery(SIGNING_TOKEN, DELIVERY_ID, timestamp, other)}`,
          headers: { 'X-Gitlab-Token': HOOK_TOKEN },
        })
      );
    });

    it('refuses a signature made for another delivery id', async () => {
      const timestamp = seconds();
      const raw = new TextEncoder().encode(text(PUSH));
      await refused(
        signed(PUSH, {
          timestamp,
          signature: `v1,${signDelivery(SIGNING_TOKEN, 'another-delivery', timestamp, raw)}`,
        })
      );
    });

    it('refuses a signature of a version it does not know', async () => {
      const timestamp = seconds();
      const raw = new TextEncoder().encode(text(PUSH));
      await refused(
        signed(PUSH, {
          timestamp,
          signature: `v2,${signDelivery(SIGNING_TOKEN, DELIVERY_ID, timestamp, raw)}`,
          headers: { 'X-Gitlab-Token': HOOK_TOKEN },
        })
      );
    });

    it.each([
      ['empty', ''],
      ['not a signature', 'v1,'],
    ])(
      'refuses a signature header that is %s, even with the right token',
      async (_label, value) => {
        await refused(
          signed(PUSH, { signature: value, headers: { 'X-Gitlab-Token': HOOK_TOKEN } })
        );
      }
    );

    it.each([
      ['too old', -(SIGNATURE_TOLERANCE_SECONDS + 60)],
      ['too far ahead', SIGNATURE_TOLERANCE_SECONDS + 60],
    ])('refuses a rightly signed delivery whose timestamp is %s', async (_label, offset) => {
      const timestamp = seconds(new Date(Date.now() + offset * 1000));
      await refused(signed(PUSH, { timestamp, headers: { 'X-Gitlab-Token': HOOK_TOKEN } }));
    });

    it('takes a signed delivery a few minutes old', async () => {
      const timestamp = seconds(new Date(Date.now() - (SIGNATURE_TOLERANCE_SECONDS - 60) * 1000));
      expect((await call(signed(PUSH, { timestamp }))).status).toBe(200);
    });

    it.each([
      ['no timestamp', 'webhook-timestamp'],
      ['no delivery id', 'webhook-id'],
    ])('refuses a signed delivery with %s', async (_label, header) => {
      const request = signed(PUSH, { headers: { 'X-Gitlab-Token': HOOK_TOKEN } });
      request.headers.delete(header);
      await refused(request);
    });

    it('refuses a timestamp that is not a number', async () => {
      await refused(signed(PUSH, { timestamp: 'now' }));
    });

    it('refuses an unsigned delivery from a Gitlab that must sign, even with the right token', async () => {
      mocks.findWebhookReceiver.mockResolvedValue(receiver({ signaturesRequired: true }));
      await refused(withToken());
    });

    it('checks before it parses: bad JSON from an unknown sender is a 401', async () => {
      await refused(withToken('{', { token: 'not-the-token' }));
    });
  });

  describe('a body it cannot read', () => {
    it.each([
      ['not json', '{'],
      ['empty', ''],
    ])('refuses a trusted delivery whose body is %s with 400', async (_label, body) => {
      const response = await call(signed(body));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid request body' });
      expectNothingStored();
    });

    it('refuses a trusted delivery with no body at all with 400', async () => {
      const response = await call(
        new Request(URL, {
          method: 'POST',
          headers: { 'X-Gitlab-Event': 'Push Hook', 'X-Gitlab-Token': HOOK_TOKEN },
        })
      );
      expect(response.status).toBe(400);
      expectNothingStored();
    });

    it('caps a delivery at 1 MiB', () => {
      expect(MAX_BODY_BYTES).toBe(1024 * 1024);
    });

    it('refuses a declared length over the cap without reading the body', async () => {
      const response = await call(
        withToken(PUSH, { headers: { 'Content-Length': String(MAX_BODY_BYTES + 1) } })
      );
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ error: 'payload too large' });
      expectNothingStored();
    });

    it('stops reading an oversized chunked body at the cap', async () => {
      const big = chunked(16 * 1024 * 1024);
      const response = await call(big.request);
      expect(response.status).toBe(413);
      // It stopped near the cap, not after all 16 MB.
      expect(big.sent()).toBeLessThanOrEqual(MAX_BODY_BYTES + 256 * 1024);
      expectNothingStored();
    });

    it('reads a chunked body under the cap', async () => {
      const bytes = new TextEncoder().encode(JSON.stringify(PUSH));
      const timestamp = seconds();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
          controller.close();
        },
      });
      const response = await call(
        new Request(URL, {
          method: 'POST',
          headers: {
            'X-Gitlab-Event': 'Push Hook',
            'webhook-id': DELIVERY_ID,
            'webhook-timestamp': timestamp,
            'webhook-signature': `v1,${signDelivery(SIGNING_TOKEN, DELIVERY_ID, timestamp, bytes)}`,
          },
          body: stream,
          duplex: 'half',
        } as RequestInit)
      );
      expect(response.status).toBe(200);
      expect(mocks.accept).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ payload: STORED_PUSH }),
        BUDGET
      );
    });
  });

  describe('an address or method it does not serve', () => {
    it('answers 404 for an id no Gitlab has, before reading anything', async () => {
      mocks.findWebhookReceiver.mockResolvedValue(null);
      const big = chunked(16 * 1024 * 1024);
      const response = await call(big.request, { webhookId: 'wh_unknown' });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not found' });
      expect(mocks.findWebhookReceiver).toHaveBeenCalledExactlyOnceWith('wh_unknown');
      expect(big.sent()).toBeLessThanOrEqual(256 * 1024);
      expectNothingStored();
    });

    it('answers 404 for a rightly formed delivery sent to an unknown id', async () => {
      mocks.findWebhookReceiver.mockResolvedValue(null);
      expect((await call(signed(), { webhookId: 'wh_unknown' })).status).toBe(404);
      expectNothingStored();
    });

    it('looks up an empty id when the address carries none', async () => {
      mocks.findWebhookReceiver.mockResolvedValue(null);
      expect((await call(signed(), {})).status).toBe(404);
      expect(mocks.findWebhookReceiver).toHaveBeenCalledExactlyOnceWith('');
    });

    it('refuses other methods, before looking the Gitlab up', async () => {
      expect((await loader()).status).toBe(405);
      for (const method of ['PUT', 'PATCH', 'DELETE']) {
        const response = await call(
          new Request(URL, {
            method,
            headers: { 'X-Gitlab-Event': 'Push Hook', 'X-Gitlab-Token': HOOK_TOKEN },
            body: JSON.stringify(PUSH),
          })
        );
        expect(response.status).toBe(405);
      }
      expect(mocks.findWebhookReceiver).not.toHaveBeenCalled();
      expectNothingStored();
    });
  });
});
