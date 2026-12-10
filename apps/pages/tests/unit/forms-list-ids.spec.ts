/**
 * The forms admin list's actions take only a string form id.
 *
 * The body is JSON, so `formId` can arrive as any value. Anything but a string
 * is answered as a missing id before the form is read or written, and nothing
 * is recorded (invalid input is no refusal). A string id reaches the read and
 * the write, scoped to the classroom, with its audit row.
 *
 * The REAL list route runs with the database, the session gate and the
 * services swapped for fakes (`importTreeWithStubs`), as
 * forms-audit-failure.spec.ts does. The service's own check runs against
 * Postgres in packages/services (`scopedIds.integration.test.ts`).
 */
import { test, expect } from '@playwright/test';

import { importTreeWithStubs, stubModule } from '../helpers/dataRequest.helpers.ts';

type Fakes = {
  reads: unknown[];
  writes: Array<{ call: string; args: unknown[] }>;
  audits: unknown[];
};
const fakes: Fakes = { reads: [], writes: [], audits: [] };
(globalThis as unknown as { __formsListIdFakes: Fakes }).__formsListIdFakes = fakes;

const DB_STUB = stubModule(`
const f = () => globalThis.__formsListIdFakes;
export const getAuthSession = async () => null;
export const GIT_IDENTITY = {};
export const prisma = {
  form: {
    findFirst: async ({ where }) => {
      f().reads.push(where);
      return { id: 'form-1', title: 'Check-in', slug: 'check-in' };
    },
  },
};
export const ClassmojiService = {
  audit: { record: async row => { f().audits.push(row); } },
  form: {
    quickUpdate: async (...args) => { f().writes.push({ call: 'quickUpdate', args }); return {}; },
    deleteForm: async (...args) => { f().writes.push({ call: 'deleteForm', args }); },
  },
};
`);

const AUTH_STUB = stubModule(`
export const assertFormAdmin = async () => ({
  classroom: { id: 'class-1', status: 'ACTIVE' },
  userId: 'staff-1',
  membership: { role: 'OWNER' },
  impersonatedBy: null,
});
export const formMutationBlocked = () => null;
`);

type RouteArgs = {
  params: Record<string, string | undefined>;
  request: Request;
  url: URL;
};
let list: { action: (args: RouteArgs) => Promise<unknown> };

test.beforeAll(async () => {
  list = await importTreeWithStubs(
    new URL('../../app/forms/admin/list.tsx', import.meta.url),
    {
      '.css': stubModule(''),
      // A CommonJS file without its extension, which Node's ESM loader cannot name.
      'dayjs/plugin/relativeTime': stubModule('export default () => {};'),
      '/app/utils/db.server.ts': DB_STUB,
      '/app/utils/formAuth.server.ts': AUTH_STUB,
    },
    'forms-list-ids'
  );
});

test.beforeEach(() => {
  fakes.reads = [];
  fakes.writes = [];
  fakes.audits = [];
});

const post = (body: unknown): RouteArgs => ({
  params: { classroomSlug: 'intro' },
  request: new Request('http://localhost/intro/forms', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  }),
  url: new URL('http://localhost/intro/forms'),
});

// Ids that are not strings (and the empty string, which is no id either).
const NOT_IDS: unknown[] = [{}, [], 42, null, ''];

for (const intent of ['update-status', 'delete'] as const) {
  test(`${intent} refuses a form id that is not a string`, async () => {
    for (const formId of NOT_IDS) {
      const value = await list.action(post({ intent, formId, status: 'CLOSED' }));
      expect(value).toEqual({ error: 'Missing form id' });
    }
    expect(fakes.reads).toEqual([]);
    expect(fakes.writes).toEqual([]);
    expect(fakes.audits).toEqual([]);
  });
}

test('a body that is not an object is answered as a missing id', async () => {
  for (const body of [null, 42, 'delete', true]) {
    expect(await list.action(post(body))).toEqual({ error: 'Missing form id' });
  }
  expect(fakes.reads).toEqual([]);
  expect(fakes.writes).toEqual([]);
  expect(fakes.audits).toEqual([]);
});

test('update-status with a string id changes that form, scoped, and records it', async () => {
  const value = await list.action(
    post({ intent: 'update-status', formId: 'form-1', status: 'CLOSED' })
  );
  expect(value).toEqual({ ok: true });
  expect(fakes.reads).toEqual([{ id: 'form-1', classroom_id: 'class-1' }]);
  expect(fakes.writes).toEqual([
    { call: 'quickUpdate', args: ['form-1', { status: 'CLOSED' }, { classroomId: 'class-1' }] },
  ]);
  expect(fakes.audits).toEqual([
    expect.objectContaining({
      resource_type: 'FORMS',
      resource_id: 'form-1',
      action: 'UPDATE',
      data: { tool: 'forms.list.update-status', status: 'CLOSED' },
    }),
  ]);
});

test('delete with a string id deletes that form, scoped, and records it', async () => {
  const value = await list.action(post({ intent: 'delete', formId: 'form-1' }));
  expect(value).toEqual({ ok: true });
  expect(fakes.writes).toEqual([
    { call: 'deleteForm', args: ['form-1', { classroomId: 'class-1' }] },
  ]);
  expect(fakes.audits).toEqual([
    expect.objectContaining({
      resource_type: 'FORMS',
      resource_id: 'form-1',
      action: 'DELETE',
      data: { tool: 'forms.list.delete', title: 'Check-in', slug: 'check-in' },
    }),
  ]);
});
