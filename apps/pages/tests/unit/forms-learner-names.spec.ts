/**
 * Other learners' names on the classroom fill page go through the shared
 * learner-name rule (`@classmoji/services/learner-name`): the roster options
 * of the page's questions and of an earlier response opened read-only, the
 * teammates to review (current and departed), and the stored peer-review
 * snapshot of the response shown and of an earlier one. The namer is asked
 * for the session user in the page's own classroom.
 *
 * The real `resolveClassroomForm` runs with its database module and the
 * learner-name module stubbed: the stub marks every name it was handed, so
 * what is pinned here is that each name the page ships went through it. The
 * rule itself (who gets which name, the Coursera default, the test student)
 * is tested in packages/services (`learnerName.test.ts` and, against
 * Postgres, `learnerName.integration.test.ts`).
 */
import { test, expect } from '@playwright/test';

import { importTreeWithStubs, stubModule } from '../helpers/dataRequest.helpers.ts';

const FORM_ID = 'form-names';
const SESSION_USER = 'user-a';
const REVISION = 'rev-1';
const ROSTER = {
  id: 'partner',
  type: 'roster_select',
  label: 'Partner',
  optionSource: 'roster',
  options: [
    { id: SESSION_USER, label: 'Ada Lovelace (ada)' },
    { id: 'user-b', label: 'Grace Hopper (grace)' },
  ],
};
const REVIEWS = {
  id: 'reviews',
  type: 'repeat_group',
  label: 'Review each teammate',
  fields: [{ id: 'note', type: 'short_text', label: 'Note', required: false }],
};
const SNAPSHOT = {
  targets: {
    reviews: [
      { user_id: 'user-b', name: 'Grace Hopper', login: 'grace', email: 'g@x.test' },
      { user_id: 'user-gone', name: 'Old Teammate', login: 'old', email: 'o@x.test' },
    ],
  },
  groups: { reviews: { team_id: 'team-1' } },
};

type Fakes = {
  manyRows: boolean;
  namerCalls: unknown[];
};
const fakes: Fakes = { manyRows: false, namerCalls: [] };
(globalThis as unknown as { __namesFakes: Fakes }).__namesFakes = fakes;

const DB_SERVER = stubModule(`
const f = () => globalThis.__namesFakes;
const FIELDS = [${JSON.stringify(ROSTER)}, ${JSON.stringify(REVIEWS)}];
const own = {
  id: 'resp-1',
  form_id: '${FORM_ID}',
  revision_id: '${REVISION}',
  user_id: '${SESSION_USER}',
  answers: {},
  resolved_context: ${JSON.stringify(SNAPSHOT)},
  submission_state: 'SUBMITTED',
  submitted_at: new Date('2026-11-01T10:00:00.000Z'),
};
export const getAuthSession = async () => ({ userId: '${SESSION_USER}' });
export const prisma = {
  user: {
    findUnique: async () => ({ id: '${SESSION_USER}', name: 'Ada Lovelace', email: 'ada@x.test', accounts: [] }),
  },
  formResponse: { count: async () => 0 },
  formRevision: { findFirst: async () => ({ id: '${REVISION}', fields: FIELDS }) },
};
export const ClassmojiService = {
  form: {
    getCurrentRevision: async () => ({ id: '${REVISION}', fields: FIELDS }),
    fieldsOf: fields => (Array.isArray(fields) ? fields : (fields?.fields ?? [])),
  },
  formResponse: {
    findOwnResponse: async () => own,
    findOwnDraft: async () => null,
    listOwnResponseSummaries: async () => ({
      total: 1,
      responses: [{ id: own.id, submitted_at: own.submitted_at }],
    }),
    ownResponseNumber: async () => 1,
    findOwnSubmittedResponse: async () => own,
  },
  formTeam: {
    resolveRepeatGroups: async () => ({
      reviews: {
        state: 'OK',
        team: { id: 'team-1', name: 'Blue' },
        targets: [{ user_id: 'user-b', name: 'Grace Hopper', login: 'grace' }],
      },
    }),
    priorTargets: context => ({
      reviews: (context?.targets?.reviews ?? []).map(t => ({ ...t, removed: false })),
    }),
    isBlockingRepeatState: () => false,
    withoutTargetEmails: context => ({
      ...context,
      targets: {
        reviews: context.targets.reviews.map(({ email, ...rest }) => rest),
      },
    }),
  },
};
`);

/** Marks every name it is handed, so the test can tell it went through. */
const LEARNER_NAME = stubModule(`
const f = () => globalThis.__namesFakes;
const mark = name => 'named:' + name;
export const learnerNamerFor = async args => {
  f().namerCalls.push(args);
  return { mode: 'first_initial', name: p => mark(p.name), shortens: () => true };
};
export const nameRosterOptions = async (fields, namer) =>
  fields.map(field =>
    field.type === 'roster_select'
      ? { ...field, options: field.options.map(o => ({ ...o, label: namer.name({ id: o.id, name: o.label }) })) }
      : field
  );
export const nameReviewTarget = (target, namer) => ({ ...target, name: namer.name({ id: target.user_id, name: target.name }) });
export const nameSnapshotTargets = (snapshot, namer) => ({
  ...snapshot,
  targets: {
    reviews: snapshot.targets.reviews.map(t => ({ ...t, name: namer.name({ id: t.user_id, name: t.name }) })),
  },
});
`);

type Load = Record<string, unknown> & { view: string };
type Resolve = (args: {
  classroom: { id: string };
  form: Record<string, unknown>;
  theme: { background: string; darkBackground: string };
  classroomName: string;
  request: Request;
  loginUrl: string;
  viewResponseId?: string | null;
}) => Promise<Load>;

let resolveClassroomForm: Resolve;

test.beforeAll(async () => {
  ({ resolveClassroomForm } = await importTreeWithStubs<{ resolveClassroomForm: Resolve }>(
    new URL('../../app/forms/fill/classroomForm.server.ts', import.meta.url),
    {
      '/app/utils/db.server.ts': DB_SERVER,
      '/app/utils/classroomRole.server.ts': stubModule(
        "export const findClassroomRole = async () => 'STUDENT';"
      ),
      '@classmoji/database': stubModule('export const GIT_IDENTITY = {};'),
      '@classmoji/services/learner-name': LEARNER_NAME,
    },
    'forms-learner-names'
  ));
});

test.beforeEach(() => {
  fakes.namerCalls = [];
});

const load = (perPerson: 'REPLACE' | 'MANY', viewResponseId: string | null = null) =>
  resolveClassroomForm({
    classroom: { id: 'class-1' },
    form: {
      id: FORM_ID,
      title: 'Peer review',
      description: null,
      status: 'OPEN',
      closes_at: null,
      response_cap: null,
      current_revision_id: REVISION,
      responses_per_person: perPerson,
    },
    theme: { background: '#fff', darkBackground: '#000' },
    classroomName: 'Intro',
    request: new Request('http://localhost/intro/forms/peer-review'),
    loginUrl: 'http://localhost/login',
    viewResponseId,
  });

const labels = (fields: unknown) =>
  (fields as Array<{ type: string; options?: Array<{ label: string }> }>)
    .filter(field => field.type === 'roster_select')
    .flatMap(field => (field.options ?? []).map(option => option.label));

test('asks the namer for the session user in the page’s own classroom', async () => {
  await load('REPLACE');
  expect(fakes.namerCalls).toEqual([{ classroomId: 'class-1', viewerId: SESSION_USER }]);
});

test('roster options, teammates to review and the stored snapshot all go through it', async () => {
  const loaded = await load('REPLACE');
  expect(loaded.view).toBe('classroom-fill');
  expect(loaded.mode).toBe('update');

  expect(labels(loaded.fields)).toEqual(['named:Ada Lovelace (ada)', 'named:Grace Hopper (grace)']);

  const targets = (loaded.reviewTargets as Record<string, Array<{ name: string }>>).reviews;
  // The current teammate, then the departed one carried from the snapshot.
  expect(targets.map(t => t.name)).toEqual(['named:Grace Hopper', 'named:Old Teammate']);
  const groups = loaded.reviewGroups as Array<{ targets: Array<{ name: string }> }>;
  expect(groups[0].targets.map(t => t.name)).toEqual(['named:Grace Hopper', 'named:Old Teammate']);

  const snapshot = loaded.resolvedContext as typeof SNAPSHOT;
  expect(snapshot.targets.reviews.map(t => t.name)).toEqual([
    'named:Grace Hopper',
    'named:Old Teammate',
  ]);
  // Emails were removed before naming, as before.
  expect(JSON.stringify(snapshot)).not.toContain('@x.test');
});

test('an earlier response opened read-only is named the same way', async () => {
  const loaded = await load('MANY', 'resp-1');
  const viewing = loaded.viewing as { fields: unknown; resolvedContext: typeof SNAPSHOT };
  expect(labels(viewing.fields)).toEqual([
    'named:Ada Lovelace (ada)',
    'named:Grace Hopper (grace)',
  ]);
  expect(viewing.resolvedContext.targets.reviews.map(t => t.name)).toEqual([
    'named:Grace Hopper',
    'named:Old Teammate',
  ]);
});
