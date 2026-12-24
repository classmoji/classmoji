/**
 * Page sections on the server: who receives which locked bodies, and the
 * `/api/page-sections` gates.
 *
 * Three layers, each held where it can be:
 *  - the rules (`~/utils/pageSections.server.ts`) — pure, called directly;
 *  - the API handlers — driven end to end with fake lookups, so every status
 *    path (401/403/404/400/409/413) runs without Postgres or a content repo;
 *  - the page loader and the class site — they need Postgres to run, so where
 *    the redaction sits in them is pinned from source (the
 *    `media-editor-gates.spec.ts` approach), and the site's static render is
 *    rendered for real.
 *
 * The leak this exists to stop is quiet: a locked body that reached a
 * student's payload, an asset map or the site's HTML looks exactly like a
 * working feature until someone opens view-source.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
// @ts-expect-error -- jsdom ships no type declarations (see block-styles.spec.ts).
import { JSDOM as UntypedJSDOM } from 'jsdom';
import { collectBlockAssetRefs } from '@classmoji/utils';

import {
  NO_SECTION_VIEWER,
  SECTION_NO_STORE_HEADERS,
  classroomOpenFor,
  documentForReader,
  documentForSite,
  handleSectionsGet,
  handleSectionsPost,
  impersonatorOf,
  isImpersonatedSession,
  parseSectionListKind,
  parseSectionRequest,
  readerSectionsFor,
  checkableHeadingTargetValid,
  sectionStatsFor,
  sectionTargetValid,
  signInUrlFor,
  type PageSectionsDeps,
  type SectionViewerAccess,
  type SectionsPage,
} from '~/utils/pageSections.server.ts';
import { openLockedSections } from '~/components/viewer/sections/sectionCheckbox.ts';
import {
  SECTION_CHECK_GUTTER,
  SECTION_CHECK_GUTTER_STEP,
  clipLeftOf,
  sectionCheckLayout,
} from '~/components/viewer/sections/useSectionCheckGutter.ts';
import { collectMediaDownloadRefs } from '~/utils/mediaDownloads.ts';
import {
  ACTIVITY_COPY,
  activityCount,
  activityLabel,
  activityListUrl,
  isNoSuchSection,
  parseActivityList,
} from '~/components/editor/sectionActivity.ts';

const JSDOM = UntypedJSDOM as new (html?: string) => { window: { document: Document } };
const parse = (html: string): Document => new JSDOM(`<body>${html}</body>`).window.document;

const source = (relative: string) =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

const text = (value: string) => [{ type: 'text', text: value, styles: {} }];

// ── Fixture document ───────────────────────────────────────────────────────
//
// A checkable heading at the top level; two columns; the left column holds a
// locked section ("outer") whose body has an image, a media file, a checkable
// heading and a NESTED locked section ("inner") with its own image; the right
// column holds a second locked section ("solo").

const MEDIA_ID = '11111111-2222-4333-8444-555555555555';

function fixture() {
  return [
    {
      id: 'h-top',
      type: 'heading',
      props: { level: 2, checkable: true },
      content: text('Part 1'),
      children: [],
    },
    { id: 'h-plain', type: 'heading', props: { level: 2 }, content: text('Plain'), children: [] },
    {
      id: 'cols',
      type: 'columnList',
      props: {},
      children: [
        {
          id: 'col-a',
          type: 'column',
          props: { width: 1 },
          children: [
            {
              id: 'outer',
              type: 'lockedSection',
              props: { title: 'Outer title' },
              children: [
                {
                  id: 'p-outer',
                  type: 'paragraph',
                  content: text('OUTER-SECRET-BODY'),
                  children: [],
                },
                {
                  id: 'img-outer',
                  type: 'image',
                  props: { url: 'pages/demo/assets/outer-secret.png', caption: 'outer img' },
                  children: [],
                },
                {
                  id: 'file-outer',
                  type: 'file',
                  props: { url: `media://${MEDIA_ID}`, name: 'answers.pdf' },
                  children: [],
                },
                {
                  id: 'h-in-outer',
                  type: 'heading',
                  props: { level: 3, checkable: true },
                  content: text('Hidden step'),
                  children: [],
                },
                {
                  id: 'inner',
                  type: 'lockedSection',
                  props: { title: 'Inner title' },
                  children: [
                    {
                      id: 'p-inner',
                      type: 'paragraph',
                      content: text('INNER-SECRET-BODY'),
                      children: [],
                    },
                    {
                      id: 'img-inner',
                      type: 'image',
                      props: { url: 'pages/demo/assets/inner-secret.png' },
                      children: [],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          id: 'col-b',
          type: 'column',
          props: { width: 1 },
          children: [
            {
              id: 'solo',
              type: 'lockedSection',
              props: { title: 'Solo title' },
              children: [
                {
                  id: 'p-solo',
                  type: 'paragraph',
                  content: text('SOLO-SECRET-BODY'),
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    },
    {
      id: 'img-public',
      type: 'image',
      props: { url: 'pages/demo/assets/public.png' },
      children: [],
    },
  ];
}

const SECRETS = ['OUTER-SECRET-BODY', 'INNER-SECRET-BODY', 'SOLO-SECRET-BODY'];
const SECRET_REFS = ['outer-secret.png', 'inner-secret.png', MEDIA_ID];

// ── Rules ──────────────────────────────────────────────────────────────────

/**
 * The reader rule, as `ClassmojiService.pageSections.sectionViewer` computes
 * it from a user's membership rows (the rule itself is unit- and
 * integration-tested in packages/services; this mirror only feeds the fakes).
 */
function viewerFrom(rows: Array<{ role: string; accepted: boolean }>): SectionViewerAccess {
  const rank: Record<string, number> = { OWNER: 4, TEACHER: 3, ASSISTANT: 2, STUDENT: 1 };
  const highest = (roles: string[]) =>
    roles.reduce<string | null>((best, r) => (!best || rank[r]! > rank[best]! ? r : best), null);
  const role = highest(rows.map(r => r.role));
  const acceptedRole = highest(rows.filter(r => r.accepted).map(r => r.role));
  const teachingTeam = acceptedRole !== null && acceptedRole !== 'STUDENT';
  const student = acceptedRole === 'STUDENT';
  const canEditAnyState = role === 'OWNER' || role === 'TEACHER';
  const revealAll = canEditAnyState || teachingTeam;
  return {
    role,
    acceptedRole,
    teachingTeam,
    student,
    canEditAnyState,
    revealAll,
    canUnlock: student && !revealAll,
    canSeeActivity: acceptedRole === 'OWNER' || acceptedRole === 'TEACHER',
    canViewDrafts: role !== null && role !== 'STUDENT',
  };
}

const STUDENT_VIEWER = viewerFrom([{ role: 'STUDENT', accepted: true }]);
const TA_VIEWER = viewerFrom([{ role: 'ASSISTANT', accepted: true }]);

test.describe('who sees locked bodies', () => {
  test('the classroom entry rule: LOCKED stays open, UNPUBLISHED only for its owner', () => {
    const owner = viewerFrom([{ role: 'OWNER', accepted: true }]);
    const teacher = viewerFrom([{ role: 'TEACHER', accepted: true }]);
    for (const viewer of [owner, teacher, TA_VIEWER, STUDENT_VIEWER]) {
      expect(classroomOpenFor({ status: 'ACTIVE', viewer })).toBe(true);
      expect(classroomOpenFor({ status: 'LOCKED', viewer })).toBe(true);
    }
    expect(classroomOpenFor({ status: 'UNPUBLISHED', viewer: owner })).toBe(true);
    for (const viewer of [teacher, TA_VIEWER, STUDENT_VIEWER, NO_SECTION_VIEWER]) {
      expect(classroomOpenFor({ status: 'UNPUBLISHED', viewer })).toBe(false);
    }
    // A pending owner invite is the owner's role for the entry gate (as MCP reads it).
    const pendingOwner = viewerFrom([{ role: 'OWNER', accepted: false }]);
    expect(classroomOpenFor({ status: 'UNPUBLISHED', viewer: pendingOwner })).toBe(true);
    expect(classroomOpenFor({ status: undefined, viewer: owner })).toBe(false);
  });

  test('a reveal-all reader gets the document untouched (same object)', () => {
    const doc = fixture();
    expect(documentForReader(doc, { revealAll: true, unlocked: {} })).toBe(doc);
  });

  test('a reader who unlocked nothing gets no body, at any depth, and no asset refs from them', () => {
    const doc = fixture();
    const before = JSON.stringify(doc);
    const out = documentForReader(doc, { revealAll: false, unlocked: {} });
    const serialized = JSON.stringify(out);
    for (const secret of SECRETS) expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('Hidden step');
    // Titles stay (the closed card shows them).
    expect(serialized).toContain('Outer title');
    expect(serialized).toContain('Solo title');
    // Nothing derived from the document can name a body's files.
    const refs = collectBlockAssetRefs(out).join(' ');
    for (const ref of SECRET_REFS) expect(refs).not.toContain(ref);
    expect(refs).toContain('public.png');
    expect(collectMediaDownloadRefs(out)).toEqual([]);
    // Input untouched (a shared content cache).
    expect(JSON.stringify(doc)).toBe(before);
  });

  test('unlocking the outer section reveals it but not the nested one', () => {
    const out = documentForReader(fixture(), {
      revealAll: false,
      unlocked: { outer: '2026-10-12T00:00:00.000Z' },
    });
    const serialized = JSON.stringify(out);
    expect(serialized).toContain('OUTER-SECRET-BODY');
    expect(serialized).not.toContain('INNER-SECRET-BODY');
    expect(serialized).not.toContain('SOLO-SECRET-BODY');
    const refs = collectBlockAssetRefs(out).join(' ');
    expect(refs).toContain('outer-secret.png');
    expect(refs).not.toContain('inner-secret.png');
  });

  test('an unlock of the nested section alone opens nothing while its parent is locked', () => {
    const serialized = JSON.stringify(
      documentForReader(fixture(), { revealAll: false, unlocked: { inner: 'x' } })
    );
    for (const secret of SECRETS) expect(serialized).not.toContain(secret);
  });

  test('`unlocked` is read as own keys only (no prototype reveal)', () => {
    const doc = [
      {
        id: 'constructor',
        type: 'lockedSection',
        props: { title: '' },
        children: [{ id: 'x', type: 'paragraph', content: text('PROTO-SECRET') }],
      },
    ];
    const serialized = JSON.stringify(documentForReader(doc, { revealAll: false, unlocked: {} }));
    expect(serialized).not.toContain('PROTO-SECRET');
  });
});

test.describe('which locked sections the viewer shows open', () => {
  // The fixture with an extra, empty locked section ("empty") at the top level.
  const withEmpty = () => [
    ...fixture(),
    { id: 'empty', type: 'lockedSection', props: { title: 'Empty title' }, children: [] },
  ];
  const AT = '2026-10-12T00:00:00.000Z';

  test('a body in the editor is open', () => {
    const doc = withEmpty();
    expect(openLockedSections(doc, [], {})).toEqual(new Set(['outer', 'inner', 'solo']));
  });

  test('an unlocked section with no body is open; one withheld from the reader is not', () => {
    const unlocked = { empty: AT };
    const content = documentForReader(withEmpty(), { revealAll: false, unlocked });
    // The editor holds the redacted document: no body anywhere.
    const open = openLockedSections(content, content, unlocked);
    expect(open).toEqual(new Set(['empty']));
  });

  test('an unlock this visit that the loaded page does not carry is not open', () => {
    // Recorded locally, but the loader's unlocks (and so its content) predate it.
    const content = documentForReader(withEmpty(), { revealAll: false, unlocked: {} });
    expect(openLockedSections(content, content, {}).has('empty')).toBe(false);
    expect(openLockedSections(content, content, {}).has('solo')).toBe(false);
  });

  test('a body redacted for this reader is not taken for an empty one', () => {
    const content = documentForReader(withEmpty(), { revealAll: false, unlocked: {} });
    // `solo` is in the loader's unlocks only if its body was sent: with an
    // unlocks map that lacks it, its empty children mean withheld.
    expect(openLockedSections(content, content, { empty: AT }).has('solo')).toBe(false);
  });

  test('a nested section inside a body not sent is not open, even if unlocked', () => {
    const unlocked = { inner: AT };
    const content = documentForReader(withEmpty(), { revealAll: false, unlocked });
    expect(openLockedSections(content, content, unlocked).has('inner')).toBe(false);
  });

  test('the loaded unlocks are read as own keys only', () => {
    const content = [
      { id: 'constructor', type: 'lockedSection', props: { title: '' }, children: [] },
      { id: '__proto__', type: 'lockedSection', props: { title: '' }, children: [] },
    ];
    expect(openLockedSections(content, content, {}).size).toBe(0);
  });

  test('malformed input opens nothing and does not throw', () => {
    expect(openLockedSections(null, undefined, {}).size).toBe(0);
    expect(openLockedSections([null, 1, 'x'], [{ type: 'lockedSection' }], {}).size).toBe(0);
  });
});

test.describe('readerSections (the loader contract)', () => {
  const state = { checked: ['h-top'], unlocked: { solo: '2026-10-12T10:00:00.000Z' } };
  const base = { impersonated: false, classroomOpen: true };

  test('anonymous: all false and empty', () => {
    expect(
      readerSectionsFor({ ...base, signedIn: false, viewer: NO_SECTION_VIEWER, state: null })
    ).toEqual({
      staff: false,
      signedIn: false,
      member: false,
      showChecks: false,
      showUnlock: false,
      canCheck: false,
      canUnlock: false,
      checked: [],
      unlocked: {},
    });
  });

  test('accepted student: can check and unlock, sees own state', () => {
    expect(readerSectionsFor({ ...base, signedIn: true, viewer: STUDENT_VIEWER, state })).toEqual({
      staff: false,
      signedIn: true,
      member: true,
      showChecks: true,
      showUnlock: true,
      canCheck: true,
      canUnlock: true,
      ...state,
    });
  });

  test('impersonated student ("View as"): drawn as the student sees it, can do nothing', () => {
    const out = readerSectionsFor({
      ...base,
      signedIn: true,
      viewer: STUDENT_VIEWER,
      impersonated: true,
      state,
    });
    expect(out).toEqual({
      staff: false,
      signedIn: true,
      // Still a member: a locked section is the student's card, never the members-only line.
      member: true,
      // The student's ticks and hold control are drawn...
      showChecks: true,
      showUnlock: true,
      // ...and nothing can be written.
      canCheck: false,
      canUnlock: false,
      ...state,
    });
  });

  test('a classroom closed to the reader (UNPUBLISHED): state sent, not drawn, nothing writable', () => {
    const out = readerSectionsFor({
      ...base,
      signedIn: true,
      viewer: STUDENT_VIEWER,
      classroomOpen: false,
      state,
    });
    expect(out).toMatchObject({
      signedIn: true,
      showChecks: false,
      showUnlock: false,
      canCheck: false,
      canUnlock: false,
    });
    expect(out.unlocked).toEqual(state.unlocked);
  });

  test('impersonated in a closed classroom: nothing drawn, nothing writable', () => {
    const out = readerSectionsFor({
      ...base,
      signedIn: true,
      viewer: STUDENT_VIEWER,
      impersonated: true,
      classroomOpen: false,
      state,
    });
    expect(out).toMatchObject({
      member: true,
      showChecks: false,
      showUnlock: false,
      canCheck: false,
      canUnlock: false,
    });
  });

  test('teaching team: staff, may check, never unlock', () => {
    const out = readerSectionsFor({
      ...base,
      signedIn: true,
      viewer: TA_VIEWER,
      state: { checked: [], unlocked: {} },
    });
    expect(out).toMatchObject({
      staff: true,
      showChecks: true,
      showUnlock: false,
      canCheck: true,
      canUnlock: false,
    });
  });

  test('teaching team viewed as ("View as"): ticks drawn, no hold control, nothing writable', () => {
    const out = readerSectionsFor({
      ...base,
      signedIn: true,
      viewer: TA_VIEWER,
      impersonated: true,
      state: { checked: ['h-top'], unlocked: {} },
    });
    expect(out).toMatchObject({
      staff: true,
      showChecks: true,
      showUnlock: false,
      canCheck: false,
      canUnlock: false,
      checked: ['h-top'],
    });
  });

  test('student with a pending TEACHER invite (edits): staff, no unlock', () => {
    const out = readerSectionsFor({
      ...base,
      signedIn: true,
      viewer: viewerFrom([
        { role: 'STUDENT', accepted: true },
        { role: 'TEACHER', accepted: false },
      ]),
      state: { checked: [], unlocked: {} },
    });
    expect(out).toMatchObject({
      staff: true,
      showChecks: true,
      showUnlock: false,
      canCheck: true,
      canUnlock: false,
    });
  });

  test('signed in without an accepted membership: no state even if handed one', () => {
    const out = readerSectionsFor({ ...base, signedIn: true, viewer: NO_SECTION_VIEWER, state });
    expect(out).toEqual({
      staff: false,
      signedIn: true,
      member: false,
      showChecks: false,
      showUnlock: false,
      canCheck: false,
      canUnlock: false,
      checked: [],
      unlocked: {},
    });
    // Viewing as a non-member draws nothing either.
    expect(
      readerSectionsFor({
        ...base,
        signedIn: true,
        viewer: NO_SECTION_VIEWER,
        impersonated: true,
        state,
      })
    ).toMatchObject({ member: false, showChecks: false, showUnlock: false, checked: [] });
  });

  test('impersonation is read off better-auth and the dev fallback alike', () => {
    expect(isImpersonatedSession({ session: { session: { impersonatedBy: 'admin-id' } } })).toBe(
      true
    );
    expect(isImpersonatedSession({ session: { session: { impersonatedBy: null } } })).toBe(false);
    expect(isImpersonatedSession({ session: { session: {} } })).toBe(false);
    expect(isImpersonatedSession(null)).toBe(false);
    expect(impersonatorOf({ session: { session: { impersonatedBy: 'admin-id' } } })).toBe(
      'admin-id'
    );
    expect(impersonatorOf({ session: { session: { impersonatedBy: '' } } })).toBeNull();
    expect(impersonatorOf(null)).toBeNull();
  });
});

test.describe('request parsing and targets', () => {
  test('parseSectionRequest accepts exactly the contract', () => {
    expect(parseSectionRequest({ pageId: 'p', blockId: 'b-1', intent: 'unlock' })).toEqual({
      pageId: 'p',
      blockId: 'b-1',
      intent: 'unlock',
    });
    for (const bad of [
      null,
      [],
      'x',
      { pageId: 'p', blockId: 'b', intent: 'delete' },
      { pageId: '', blockId: 'b', intent: 'check' },
      { pageId: 'p', blockId: { $ne: '' }, intent: 'check' },
      { pageId: 'p', blockId: 'a'.repeat(65), intent: 'check' },
      { pageId: 'p', blockId: 'has space', intent: 'check' },
      { pageId: { in: ['a'] }, blockId: 'b', intent: 'check' },
    ]) {
      expect(parseSectionRequest(bad)).toBeNull();
    }
  });

  test('targets are checked by type in the given tree', () => {
    const doc = fixture();
    expect(sectionTargetValid(doc, 'h-top', 'check')).toBe(true);
    expect(sectionTargetValid(doc, 'h-plain', 'check')).toBe(false);
    expect(sectionTargetValid(doc, 'outer', 'check')).toBe(false);
    expect(sectionTargetValid(doc, 'outer', 'unlock')).toBe(true);
    expect(sectionTargetValid(doc, 'h-top', 'unlock')).toBe(false);
    expect(sectionTargetValid(doc, 'nope', 'unlock')).toBe(false);
  });
});

// ── API handlers ───────────────────────────────────────────────────────────

type Page = SectionsPage & { title: string };

const ORIGIN = 'http://pages.test';
const CLASS_A = 'class-a';
const CLASS_B = 'class-b';

const CLASS_LOCKED = 'class-locked';
const CLASS_UNPUBLISHED = 'class-unpublished';

type MemberRow = { role: string; accepted: boolean };
const accepted = (role: string): MemberRow => ({ role, accepted: true });
const pending = (role: string): MemberRow => ({ role, accepted: false });

/** Users and their membership rows (role + invite state), per classroom. */
const MEMBERS: Record<string, Record<string, MemberRow[]>> = {
  'student-1': {
    [CLASS_A]: [accepted('STUDENT')],
    [CLASS_LOCKED]: [accepted('STUDENT')],
    [CLASS_UNPUBLISHED]: [accepted('STUDENT')],
  },
  'student-2': { [CLASS_A]: [accepted('STUDENT')] },
  'ta-1': { [CLASS_A]: [accepted('ASSISTANT')] },
  'teacher-1': { [CLASS_A]: [accepted('TEACHER')], [CLASS_UNPUBLISHED]: [accepted('TEACHER')] },
  'owner-1': {
    [CLASS_A]: [accepted('OWNER')],
    [CLASS_LOCKED]: [accepted('OWNER')],
    [CLASS_UNPUBLISHED]: [accepted('OWNER')],
  },
  'owner-b': { [CLASS_B]: [accepted('OWNER')] },
  'student-b': { [CLASS_B]: [accepted('STUDENT')] },
  'pending-1': { [CLASS_A]: [pending('STUDENT')] },
  // An accepted student whose TEACHER invite is still pending: edits, so reveals all.
  'student-pending-teacher': { [CLASS_A]: [accepted('STUDENT'), pending('TEACHER')] },
  // A pending TEACHER (no accepted row): edits, but is no accepted member.
  'pending-teacher': { [CLASS_A]: [pending('TEACHER')] },
  // An accepted student with a pending ASSISTANT invite: still a student.
  'student-pending-ta': { [CLASS_A]: [accepted('STUDENT'), pending('ASSISTANT')] },
};

const inClass = (classroomId: string, status = 'ACTIVE') => ({
  classroom_id: classroomId,
  classroom: { status },
});

const PAGES: Record<string, Page> = {
  'page-a': { id: 'page-a', ...inClass(CLASS_A), is_draft: false, title: 'A' },
  'draft-a': { id: 'draft-a', ...inClass(CLASS_A), is_draft: true, title: 'Draft' },
  'page-b': { id: 'page-b', ...inClass(CLASS_B), is_draft: false, title: 'B' },
  'page-locked': {
    id: 'page-locked',
    ...inClass(CLASS_LOCKED, 'LOCKED'),
    is_draft: false,
    title: 'Archived',
  },
  'page-unpublished': {
    id: 'page-unpublished',
    ...inClass(CLASS_UNPUBLISHED, 'UNPUBLISHED'),
    is_draft: false,
    title: 'Unpublished',
  },
};

function makeDeps(overrides: Partial<PageSectionsDeps<Page>> = {}) {
  const calls = {
    setChecked: [] as unknown[],
    recordUnlock: [] as unknown[],
    sectionActivity: [] as unknown[],
    sectionViewer: [] as unknown[],
    audit: [] as unknown[],
    loadReaderBlocks: 0,
  };
  const unlocks: Record<string, Record<string, string>> = {}; // userId -> blockId -> iso
  const checkedKeys = new Set<string>(); // `${pageId}|${userId}|${blockId}`
  const deps: PageSectionsDeps<Page> = {
    async getSession(request) {
      const user = request.headers.get('x-user');
      if (!user) return null;
      const by = request.headers.get('x-impersonated-by');
      return {
        userId: user,
        impersonated: request.headers.get('x-impersonated') === '1' || Boolean(by),
        impersonatedBy: by,
      };
    },
    async findPage(id) {
      return PAGES[id] ?? null;
    },
    async sectionViewer({ userId, classroomId }) {
      calls.sectionViewer.push({ userId, classroomId });
      return viewerFrom(MEMBERS[userId]?.[classroomId] ?? []);
    },
    async readerState({ userId }) {
      return { checked: [], unlocked: { ...(unlocks[userId] ?? {}) } };
    },
    async loadReaderBlocks() {
      calls.loadReaderBlocks++;
      return fixture();
    },
    async setChecked(args) {
      calls.setChecked.push(args);
      // Like the service: `changed` only when the row was made or removed.
      const key = `${args.pageId}|${args.userId}|${args.blockId}`;
      const changed = args.checked ? !checkedKeys.has(key) : checkedKeys.has(key);
      if (args.checked) checkedKeys.add(key);
      else checkedKeys.delete(key);
      return { checked: args.checked, changed };
    },
    async recordUnlock(args) {
      calls.recordUnlock.push(args);
      const at = new Date('2026-10-12T15:00:00.000Z');
      const created = !unlocks[args.userId]?.[args.blockId];
      unlocks[args.userId] = { ...(unlocks[args.userId] ?? {}), [args.blockId]: at.toISOString() };
      return { unlockedAt: at, created };
    },
    async sectionActivity(args) {
      calls.sectionActivity.push(args);
      if (args.page.classroom_id !== PAGES[args.page.id]?.classroom_id) return null;
      // Like the service: the list not asked for comes back empty. Each list
      // has its own student, so a response carrying the wrong one shows.
      return {
        students: 2,
        unlocks:
          args.only === 'unlocks'
            ? [
                {
                  userId: 'student-1',
                  name: 'Student One',
                  login: 'fake-student-1',
                  avatarUrl: null,
                  at: new Date('2026-10-12T15:00:00.000Z'),
                },
              ]
            : [],
        checks:
          args.only === 'checks'
            ? [
                {
                  userId: 'student-2',
                  name: 'Student Two',
                  login: 'fake-student-2',
                  avatarUrl: 'https://avatars.test/2.png',
                  at: new Date('2026-10-12T16:30:00.000Z'),
                },
                {
                  userId: 'student-1',
                  name: null,
                  login: 'fake-student-1',
                  avatarUrl: null,
                  at: new Date('2026-10-12T14:00:00.000Z'),
                },
              ]
            : [],
      };
    },
    async audit(args) {
      calls.audit.push(args);
    },
    isValidationError: error =>
      error instanceof Error && error.name === 'PageSectionsValidationError',
    ...overrides,
  };
  return { deps, calls, unlocks };
}

function post(
  body: unknown,
  {
    user,
    impersonated,
    origin = ORIGIN,
  }: { user?: string; impersonated?: boolean; origin?: string } = {}
) {
  const headers: Record<string, string> = { 'content-type': 'application/json', origin };
  if (user) headers['x-user'] = user;
  if (impersonated) headers['x-impersonated'] = '1';
  return new Request(`${ORIGIN}/api/page-sections`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function get(
  query: string,
  user?: string,
  { method = 'GET', impersonatedBy }: { method?: string; impersonatedBy?: string } = {}
) {
  const headers: Record<string, string> = {};
  if (user) headers['x-user'] = user;
  if (impersonatedBy) headers['x-impersonated-by'] = impersonatedBy;
  return new Request(`${ORIGIN}/api/page-sections?${query}`, { method, headers });
}

async function call(response: Promise<Response>) {
  const res = await response;
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
    headers: res.headers,
  };
}

test.describe('POST /api/page-sections', () => {
  test('every answer is private, no-store, varied on Cookie', async () => {
    const { deps } = makeDeps();
    for (const req of [
      post({ pageId: 'page-a', blockId: 'h-top', intent: 'check' }, { user: 'student-1' }),
      post({ pageId: 'page-a', blockId: 'h-top', intent: 'check' }),
      post({ pageId: 'nope', blockId: 'h-top', intent: 'check' }, { user: 'student-1' }),
    ]) {
      const res = await handleSectionsPost(req, deps);
      for (const [key, value] of Object.entries(SECTION_NO_STORE_HEADERS)) {
        expect(res.headers.get(key)).toBe(value);
      }
    }
  });

  test('method, origin, size and shape are refused before anything is read', async () => {
    const { deps, calls } = makeDeps();
    const wrongMethod = new Request(`${ORIGIN}/api/page-sections`, { method: 'PUT', body: '{}' });
    expect((await handleSectionsPost(wrongMethod, deps)).status).toBe(405);
    expect(
      (
        await handleSectionsPost(
          post(
            { pageId: 'page-a', blockId: 'h-top', intent: 'check' },
            {
              user: 'student-1',
              origin: 'https://evil.example',
            }
          ),
          deps
        )
      ).status
    ).toBe(403);
    expect(
      (await handleSectionsPost(post('x'.repeat(5000), { user: 'student-1' }), deps)).status
    ).toBe(413);
    expect((await handleSectionsPost(post('{nope', { user: 'student-1' }), deps)).status).toBe(400);
    expect(
      (
        await handleSectionsPost(
          post({ pageId: 'page-a', blockId: 'h-top', intent: 'delete' }, { user: 'student-1' }),
          deps
        )
      ).status
    ).toBe(400);
    expect(calls.loadReaderBlocks).toBe(0);
  });

  test('anonymous → 401', async () => {
    const { deps } = makeDeps();
    const res = await call(
      handleSectionsPost(post({ pageId: 'page-a', blockId: 'h-top', intent: 'check' }), deps)
    );
    expect(res.status).toBe(401);
  });

  test('unknown page, another classroom’s page, and a pending invite all look the same: 404', async () => {
    const { deps, calls } = makeDeps();
    const unknown = await call(
      handleSectionsPost(
        post({ pageId: 'nope', blockId: 'h-top', intent: 'check' }, { user: 'student-1' }),
        deps
      )
    );
    const crossClass = await call(
      handleSectionsPost(
        post({ pageId: 'page-b', blockId: 'h-top', intent: 'check' }, { user: 'student-1' }),
        deps
      )
    );
    const pending = await call(
      handleSectionsPost(
        post({ pageId: 'page-a', blockId: 'h-top', intent: 'check' }, { user: 'pending-1' }),
        deps
      )
    );
    expect([unknown.status, crossClass.status, pending.status]).toEqual([404, 404, 404]);
    expect(crossClass.body).toEqual(unknown.body);
    expect(pending.body).toEqual(unknown.body);
    expect(calls.loadReaderBlocks).toBe(0);
    expect(calls.setChecked).toEqual([]);
  });

  test('a draft is 404 for a student, open to OWNER/TEACHER/ASSISTANT', async () => {
    const { deps } = makeDeps();
    expect(
      (
        await call(
          handleSectionsPost(
            post({ pageId: 'draft-a', blockId: 'h-top', intent: 'check' }, { user: 'student-1' }),
            deps
          )
        )
      ).status
    ).toBe(404);
    expect(
      (
        await call(
          handleSectionsPost(
            post({ pageId: 'draft-a', blockId: 'h-top', intent: 'check' }, { user: 'ta-1' }),
            deps
          )
        )
      ).status
    ).toBe(200);
  });

  test('impersonated sessions write nothing: 403', async () => {
    const { deps, calls } = makeDeps();
    for (const intent of ['check', 'uncheck', 'unlock']) {
      const blockId = intent === 'unlock' ? 'outer' : 'h-top';
      const res = await call(
        handleSectionsPost(
          post({ pageId: 'page-a', blockId, intent }, { user: 'student-1', impersonated: true }),
          deps
        )
      );
      expect(res.status).toBe(403);
    }
    expect(calls.setChecked).toEqual([]);
    expect(calls.recordUnlock).toEqual([]);
  });

  test('check and uncheck write this user’s row only', async () => {
    const { deps, calls } = makeDeps();
    const checked = await call(
      handleSectionsPost(
        post({ pageId: 'page-a', blockId: 'h-top', intent: 'check' }, { user: 'student-1' }),
        deps
      )
    );
    expect(checked).toMatchObject({ status: 200, body: { ok: true, checked: true } });
    const unchecked = await call(
      handleSectionsPost(
        post({ pageId: 'page-a', blockId: 'h-top', intent: 'uncheck' }, { user: 'student-2' }),
        deps
      )
    );
    expect(unchecked).toMatchObject({ status: 200, body: { ok: true, checked: false } });
    expect(calls.setChecked).toEqual([
      { pageId: 'page-a', userId: 'student-1', blockId: 'h-top', checked: true },
      { pageId: 'page-a', userId: 'student-2', blockId: 'h-top', checked: false },
    ]);
  });

  test('forged and wrong-type block ids are 400', async () => {
    const { deps, calls } = makeDeps();
    for (const [blockId, intent] of [
      ['forged-id', 'check'],
      ['forged-id', 'unlock'],
      ['h-plain', 'check'], // a heading, not checkable
      ['outer', 'check'], // a locked section is not a heading
      ['h-top', 'unlock'], // a heading is not a locked section
    ] as const) {
      const res = await call(
        handleSectionsPost(post({ pageId: 'page-a', blockId, intent }, { user: 'student-1' }), deps)
      );
      expect(res.status, `${intent} ${blockId}`).toBe(400);
    }
    expect(calls.setChecked).toEqual([]);
    expect(calls.recordUnlock).toEqual([]);
  });

  test('blocks inside a body this student has not unlocked do not exist for them', async () => {
    const { deps, calls } = makeDeps();
    // The nested lock and the heading inside the outer body: 400 while outer is locked.
    expect(
      (
        await call(
          handleSectionsPost(
            post({ pageId: 'page-a', blockId: 'inner', intent: 'unlock' }, { user: 'student-1' }),
            deps
          )
        )
      ).status
    ).toBe(400);
    expect(
      (
        await call(
          handleSectionsPost(
            post(
              { pageId: 'page-a', blockId: 'h-in-outer', intent: 'check' },
              { user: 'student-1' }
            ),
            deps
          )
        )
      ).status
    ).toBe(400);
    expect(calls.recordUnlock).toEqual([]);

    // Unlock outer → both become reachable for THIS student.
    const unlocked = await call(
      handleSectionsPost(
        post({ pageId: 'page-a', blockId: 'outer', intent: 'unlock' }, { user: 'student-1' }),
        deps
      )
    );
    expect(unlocked.status).toBe(200);
    expect(
      (
        await call(
          handleSectionsPost(
            post({ pageId: 'page-a', blockId: 'inner', intent: 'unlock' }, { user: 'student-1' }),
            deps
          )
        )
      ).status
    ).toBe(200);
    expect(
      (
        await call(
          handleSectionsPost(
            post(
              { pageId: 'page-a', blockId: 'h-in-outer', intent: 'check' },
              { user: 'student-1' }
            ),
            deps
          )
        )
      ).status
    ).toBe(200);

    // ...and still not for another student.
    expect(
      (
        await call(
          handleSectionsPost(
            post({ pageId: 'page-a', blockId: 'inner', intent: 'unlock' }, { user: 'student-2' }),
            deps
          )
        )
      ).status
    ).toBe(400);
  });

  test('the teaching team validates against the whole document', async () => {
    const { deps } = makeDeps();
    expect(
      (
        await call(
          handleSectionsPost(
            post({ pageId: 'page-a', blockId: 'h-in-outer', intent: 'check' }, { user: 'ta-1' }),
            deps
          )
        )
      ).status
    ).toBe(200);
  });

  test('unlock answers with the time and nothing else', async () => {
    const { deps, calls } = makeDeps();
    const res = await call(
      handleSectionsPost(
        post({ pageId: 'page-a', blockId: 'solo', intent: 'unlock' }, { user: 'student-1' }),
        deps
      )
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, unlockedAt: '2026-10-12T15:00:00.000Z' });
    expect(JSON.stringify(res.body)).not.toContain('SECRET');
    // The classroom recorded is the page's own.
    expect(calls.recordUnlock).toEqual([
      { page: { id: 'page-a', classroom_id: CLASS_A }, userId: 'student-1', blockId: 'solo' },
    ]);
  });

  test('staff cannot unlock: 409, nothing recorded', async () => {
    const { deps, calls } = makeDeps();
    for (const user of ['ta-1', 'teacher-1', 'owner-1']) {
      const res = await call(
        handleSectionsPost(
          post({ pageId: 'page-a', blockId: 'solo', intent: 'unlock' }, { user }),
          deps
        )
      );
      expect(res.status, user).toBe(409);
    }
    // An accepted student whose pending TEACHER invite makes them an editor.
    expect(
      (
        await call(
          handleSectionsPost(
            post(
              { pageId: 'page-a', blockId: 'solo', intent: 'unlock' },
              { user: 'student-pending-teacher' }
            ),
            deps
          )
        )
      ).status
    ).toBe(409);
    expect(calls.recordUnlock).toEqual([]);
  });

  test('a service validation error is a 400, anything else propagates', async () => {
    const validation = Object.assign(new Error('Invalid block id'), {
      name: 'PageSectionsValidationError',
    });
    const { deps } = makeDeps({
      setChecked: async () => {
        throw validation;
      },
    });
    expect(
      (
        await call(
          handleSectionsPost(
            post({ pageId: 'page-a', blockId: 'h-top', intent: 'check' }, { user: 'student-1' }),
            deps
          )
        )
      ).status
    ).toBe(400);

    const { deps: broken } = makeDeps({
      setChecked: async () => {
        throw new Error('db down');
      },
    });
    const failed = await call(
      handleSectionsPost(
        post({ pageId: 'page-a', blockId: 'h-top', intent: 'check' }, { user: 'student-1' }),
        broken
      )
    );
    expect(failed.status).toBe(500);
    expect(JSON.stringify(failed.body)).not.toContain('db down');
    for (const [key, value] of Object.entries(SECTION_NO_STORE_HEADERS)) {
      expect(failed.headers.get(key)).toBe(value);
    }
  });

  test('a failing session lookup is a no-store 500, not a sign-in prompt', async () => {
    const { deps } = makeDeps({
      getSession: async () => {
        throw new Error('session store down');
      },
    });
    for (const res of [
      await call(
        handleSectionsPost(
          post({ pageId: 'page-a', blockId: 'h-top', intent: 'check' }, { user: 'student-1' }),
          deps
        )
      ),
      await call(handleSectionsGet(get('pageId=page-a&blockId=solo', 'owner-1'), deps)),
    ]) {
      expect(res.status).toBe(500);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
  });

  test('drafts follow the reader rule: pending teacher yes, pending assistant yes (bodies still redacted), plain student no', async () => {
    const { deps } = makeDeps();
    const draftCheck = (user: string, blockId = 'h-top') =>
      call(
        handleSectionsPost(post({ pageId: 'draft-a', blockId, intent: 'check' }, { user }), deps)
      );
    // Accepted student + pending TEACHER: edits, so the draft opens (as in the loader).
    expect((await draftCheck('student-pending-teacher')).status).toBe(200);
    // Accepted student + pending ASSISTANT: OWNER/TEACHER/ASSISTANT in any invite
    // state may open drafts (the pages app's existing rule)...
    expect((await draftCheck('student-pending-ta')).status).toBe(200);
    // ...but they do not reveal all: a heading inside a locked body is still
    // not there for them, while a revealing teacher reaches it.
    expect((await draftCheck('student-pending-ta', 'h-in-outer')).status).toBe(400);
    expect((await draftCheck('student-pending-teacher', 'h-in-outer')).status).toBe(200);
    // A plain accepted student still gets the draft as not found.
    expect((await draftCheck('student-2')).status).toBe(404);
  });

  test('archived (LOCKED) classrooms keep reader state; UNPUBLISHED keeps it for the owner only', async () => {
    const { deps, calls } = makeDeps();
    const send = (pageId: string, user: string, blockId = 'h-top', intent = 'check') =>
      call(handleSectionsPost(post({ pageId, blockId, intent }, { user }), deps));

    expect((await send('page-locked', 'student-1')).status).toBe(200);
    expect((await send('page-locked', 'student-1', 'solo', 'unlock')).status).toBe(200);
    expect((await send('page-locked', 'owner-1')).status).toBe(200);

    const refused = [
      await send('page-unpublished', 'student-1'),
      await send('page-unpublished', 'student-1', 'solo', 'unlock'),
      await send('page-unpublished', 'teacher-1'),
    ];
    for (const res of refused) {
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: 'CLASSROOM_UNPUBLISHED' });
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
    expect((await send('page-unpublished', 'owner-1')).status).toBe(200);

    // Exactly the allowed writes reached the service.
    expect(calls.setChecked.map(c => (c as { userId: string }).userId)).toEqual([
      'student-1',
      'owner-1',
      'owner-1',
    ]);
    expect(calls.recordUnlock).toHaveLength(1);
  });

  test('audit: a first unlock is a CREATE, a repeat logs nothing', async () => {
    const { deps, calls } = makeDeps();
    const body = { pageId: 'page-a', blockId: 'solo', intent: 'unlock' };
    await handleSectionsPost(post(body, { user: 'student-1' }), deps);
    await handleSectionsPost(post(body, { user: 'student-1' }), deps);
    expect(calls.audit).toEqual([
      {
        userId: 'student-1',
        classroomId: CLASS_A,
        role: 'STUDENT',
        pageId: 'page-a',
        action: 'CREATE',
        data: { tool: 'page_section_unlock', via: 'web', page_id: 'page-a', block_id: 'solo' },
      },
    ]);
  });

  test('audit: check is a CREATE, uncheck a DELETE, both with the new state', async () => {
    const { deps, calls } = makeDeps();
    await handleSectionsPost(
      post({ pageId: 'page-a', blockId: 'h-top', intent: 'check' }, { user: 'student-1' }),
      deps
    );
    await handleSectionsPost(
      post({ pageId: 'page-a', blockId: 'h-top', intent: 'check' }, { user: 'ta-1' }),
      deps
    );
    await handleSectionsPost(
      post({ pageId: 'page-a', blockId: 'h-top', intent: 'uncheck' }, { user: 'ta-1' }),
      deps
    );
    const checkRow = (checked: boolean) => ({
      tool: 'page_section_check',
      via: 'web',
      page_id: 'page-a',
      block_id: 'h-top',
      checked,
    });
    // Each check row is a real change.
    expect(calls.audit).toEqual([
      {
        userId: 'student-1',
        classroomId: CLASS_A,
        role: 'STUDENT',
        pageId: 'page-a',
        action: 'CREATE',
        data: checkRow(true),
      },
      {
        userId: 'ta-1',
        classroomId: CLASS_A,
        role: 'ASSISTANT',
        pageId: 'page-a',
        action: 'CREATE',
        data: checkRow(true),
      },
      {
        userId: 'ta-1',
        classroomId: CLASS_A,
        role: 'ASSISTANT',
        pageId: 'page-a',
        action: 'DELETE',
        data: checkRow(false),
      },
    ]);
  });

  test('audit: the actor role is the ACCEPTED one (a pending teacher invite is not it)', async () => {
    const { deps, calls } = makeDeps();
    await handleSectionsPost(
      post(
        { pageId: 'page-a', blockId: 'h-top', intent: 'check' },
        { user: 'student-pending-teacher' }
      ),
      deps
    );
    expect(calls.audit).toHaveLength(1);
    expect(calls.audit[0]).toMatchObject({ role: 'STUDENT' });
  });

  test('audit: check → uncheck → check is three rows', async () => {
    const { deps, calls } = makeDeps();
    for (const intent of ['check', 'uncheck', 'check']) {
      await handleSectionsPost(
        post({ pageId: 'page-a', blockId: 'h-top', intent }, { user: 'student-1' }),
        deps
      );
    }
    expect(calls.audit.map(row => (row as { action: string }).action)).toEqual([
      'CREATE',
      'DELETE',
      'CREATE',
    ]);
  });

  test('audit: a repeat check or a repeat uncheck writes no audit row', async () => {
    const { deps, calls } = makeDeps();
    const send = (intent: string) =>
      handleSectionsPost(
        post({ pageId: 'page-a', blockId: 'h-top', intent }, { user: 'student-1' }),
        deps
      );

    // Unchecking something never checked: no change, no row.
    expect((await call(send('uncheck'))).status).toBe(200);
    expect(calls.audit).toEqual([]);

    await send('check');
    await send('check'); // repeat
    expect(calls.audit).toHaveLength(1);
    expect(calls.audit[0]).toMatchObject({ action: 'CREATE' });

    await send('uncheck');
    await send('uncheck'); // repeat
    expect(calls.audit).toHaveLength(2);
    expect(calls.audit[1]).toMatchObject({ action: 'DELETE' });

    // Every request still reached the service and answered with the state.
    expect(calls.setChecked).toHaveLength(5);
  });

  test('audit: refused requests log nothing; a failed audit does not fail the write', async () => {
    const { deps, calls } = makeDeps();
    for (const [blockId, intent, user] of [
      ['forged', 'check', 'student-1'],
      ['solo', 'unlock', 'ta-1'],
      ['solo', 'unlock', 'pending-1'],
    ]) {
      await handleSectionsPost(post({ pageId: 'page-a', blockId, intent }, { user }), deps);
    }
    await handleSectionsPost(
      post(
        { pageId: 'page-a', blockId: 'h-top', intent: 'check' },
        { user: 'student-1', impersonated: true }
      ),
      deps
    );
    expect(calls.audit).toEqual([]);

    // The audit service's `record` answers a failed write; it does not throw.
    const { deps: noAudit, calls: noAuditCalls } = makeDeps({
      audit: async () => ({ written: false, reason: 'audit write failed: audit down' }),
    });
    const res = await call(
      handleSectionsPost(
        post({ pageId: 'page-a', blockId: 'solo', intent: 'unlock' }, { user: 'student-1' }),
        noAudit
      )
    );
    expect(res.status).toBe(200);
    expect(noAuditCalls.recordUnlock).toHaveLength(1);
  });
});

test.describe('GET /api/page-sections', () => {
  test('owner and teacher of the page’s classroom get the list, ISO times, audited', async () => {
    for (const user of ['owner-1', 'teacher-1']) {
      const { deps, calls } = makeDeps();
      const res = await call(handleSectionsGet(get('pageId=page-a&blockId=solo', user), deps));
      expect(res.status, user).toBe(200);
      expect(res.body).toEqual({
        students: 2,
        unlocks: [
          {
            userId: 'student-1',
            name: 'Student One',
            login: 'fake-student-1',
            avatarUrl: null,
            unlockedAt: '2026-10-12T15:00:00.000Z',
          },
        ],
      });
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      // The page row already loaded is the scope, and only unlocks are read.
      expect(calls.sectionActivity).toEqual([
        { page: { id: 'page-a', classroom_id: CLASS_A }, blockId: 'solo', only: 'unlocks' },
      ]);
      expect(calls.audit).toHaveLength(1);
      expect(calls.audit[0]).toEqual({
        userId: user,
        classroomId: CLASS_A,
        role: user === 'owner-1' ? 'OWNER' : 'TEACHER',
        pageId: 'page-a',
        action: 'VIEW',
        data: { tool: 'page_section_unlocks', via: 'web', page_id: 'page-a', block_id: 'solo' },
      });
    }
  });

  test('student, assistant, pending invite, other classroom’s owner, unknown page: identical 404', async () => {
    const { deps, calls } = makeDeps();
    const answers = [];
    for (const [query, user] of [
      ['pageId=page-a&blockId=solo', 'student-1'],
      ['pageId=page-a&blockId=solo', 'ta-1'],
      ['pageId=page-a&blockId=solo', 'pending-1'],
      // A pending TEACHER edits the page but sees no one's activity (MCP agrees).
      ['pageId=page-a&blockId=solo', 'pending-teacher'],
      ['pageId=page-a&blockId=solo', 'student-pending-teacher'],
      ['pageId=page-a&blockId=solo', 'owner-b'], // staff of ANOTHER classroom
      ['pageId=nope&blockId=solo', 'owner-1'],
      ['blockId=solo', 'owner-1'],
    ] as const) {
      answers.push(await call(handleSectionsGet(get(query, user), deps)));
    }
    for (const answer of answers) {
      expect(answer.status).toBe(404);
      expect(answer.body).toEqual(answers[0]!.body);
    }
    expect(calls.sectionActivity).toEqual([]);
    expect(calls.audit).toEqual([]);
  });

  test('a page from class B asked by class A’s owner never reaches the activity query', async () => {
    const { deps, calls } = makeDeps();
    const res = await call(handleSectionsGet(get('pageId=page-b&blockId=solo', 'owner-1'), deps));
    expect(res.status).toBe(404);
    expect(calls.sectionActivity).toEqual([]);
  });

  test('anonymous → 401; a malformed block id from staff → 400', async () => {
    const { deps } = makeDeps();
    expect((await call(handleSectionsGet(get('pageId=page-a&blockId=solo'), deps))).status).toBe(
      401
    );
    expect(
      (await call(handleSectionsGet(get('pageId=page-a&blockId=bad%20id', 'owner-1'), deps))).status
    ).toBe(400);
  });

  test('a HEAD request answers the same and writes no VIEW row', async () => {
    const { deps, calls } = makeDeps();
    const res = await handleSectionsGet(
      get('pageId=page-a&blockId=solo', 'teacher-1', { method: 'HEAD' }),
      deps
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(calls.audit).toEqual([]);
  });

  test('an impersonated view records who was viewing as the staff member', async () => {
    const { deps, calls } = makeDeps();
    await handleSectionsGet(
      get('pageId=page-a&blockId=solo', 'teacher-1', { impersonatedBy: 'admin-9' }),
      deps
    );
    expect(calls.audit).toHaveLength(1);
    expect((calls.audit[0] as { data: Record<string, unknown> }).data).toEqual({
      tool: 'page_section_unlocks',
      via: 'web',
      page_id: 'page-a',
      block_id: 'solo',
      impersonated_by: 'admin-9',
    });
  });

  test('UNPUBLISHED classroom: the list is the owner’s only (as the MCP entry gate)', async () => {
    const { deps, calls } = makeDeps();
    const teacher = await call(
      handleSectionsGet(get('pageId=page-unpublished&blockId=solo', 'teacher-1'), deps)
    );
    expect(teacher.status).toBe(403);
    expect(teacher.body).toMatchObject({ code: 'CLASSROOM_UNPUBLISHED' });
    const owner = await call(
      handleSectionsGet(get('pageId=page-unpublished&blockId=solo', 'owner-1'), deps)
    );
    expect(owner.status).toBe(200);
    expect(calls.sectionActivity).toHaveLength(1);
  });

  test('a failed audit does not fail the list', async () => {
    // The audit service's `record` answers a failed write; it does not throw.
    const { deps } = makeDeps({
      audit: async () => ({ written: false, reason: 'audit write failed: audit down' }),
    });
    expect(
      (await call(handleSectionsGet(get('pageId=page-a&blockId=solo', 'teacher-1'), deps))).status
    ).toBe(200);
  });
});

test.describe('GET /api/page-sections?kind=check', () => {
  const CHECKS_BODY = {
    students: 2,
    checks: [
      {
        userId: 'student-2',
        name: 'Student Two',
        login: 'fake-student-2',
        avatarUrl: 'https://avatars.test/2.png',
        checkedAt: '2026-10-12T16:30:00.000Z',
      },
      {
        userId: 'student-1',
        name: null,
        login: 'fake-student-1',
        avatarUrl: null,
        checkedAt: '2026-10-12T14:00:00.000Z',
      },
    ],
  };

  test('owner and teacher get who ticked the heading, newest first, audited as page_section_checks', async () => {
    for (const user of ['owner-1', 'teacher-1']) {
      const { deps, calls } = makeDeps();
      const res = await call(
        handleSectionsGet(get('pageId=page-a&blockId=h-top&kind=check', user), deps)
      );
      expect(res.status, user).toBe(200);
      // The checks list only: no `unlocks` key, and none of its rows.
      expect(res.body).toEqual(CHECKS_BODY);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(res.headers.get('vary')).toBe('Cookie');
      expect(calls.sectionActivity).toEqual([
        { page: { id: 'page-a', classroom_id: CLASS_A }, blockId: 'h-top', only: 'checks' },
      ]);
      expect(calls.audit).toEqual([
        {
          userId: user,
          classroomId: CLASS_A,
          role: user === 'owner-1' ? 'OWNER' : 'TEACHER',
          pageId: 'page-a',
          action: 'VIEW',
          data: { tool: 'page_section_checks', via: 'web', page_id: 'page-a', block_id: 'h-top' },
        },
      ]);
    }
  });

  test('current students only: the count and rows are the service’s current-student list, passed through', async () => {
    // The current-student filter is the service's (`sectionActivity`, unit and
    // integration tested in packages/services); this route must ask for the
    // checks of this page row and add nothing of its own.
    const { deps, calls } = makeDeps({
      async sectionActivity(args) {
        calls.sectionActivity.push(args);
        return { students: 0, unlocks: [], checks: [] };
      },
    });
    const res = await call(
      handleSectionsGet(get('pageId=page-a&blockId=h-top&kind=check', 'teacher-1'), deps)
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ students: 0, checks: [] });
    expect(calls.sectionActivity).toEqual([
      { page: { id: 'page-a', classroom_id: CLASS_A }, blockId: 'h-top', only: 'checks' },
    ]);
  });

  test('staff validate against the whole document: a heading inside a locked body is found', async () => {
    const { deps } = makeDeps();
    const res = await call(
      handleSectionsGet(get('pageId=page-a&blockId=h-in-outer&kind=check', 'owner-1'), deps)
    );
    expect(res.status).toBe(200);
  });

  test('student, assistant, pending invites, other classroom’s owner, unknown page: identical 404', async () => {
    const { deps, calls } = makeDeps();
    const answers = [];
    for (const [query, user] of [
      ['pageId=page-a&blockId=h-top&kind=check', 'student-1'],
      ['pageId=page-a&blockId=h-top&kind=check', 'ta-1'],
      ['pageId=page-a&blockId=h-top&kind=check', 'pending-1'],
      ['pageId=page-a&blockId=h-top&kind=check', 'pending-teacher'],
      ['pageId=page-a&blockId=h-top&kind=check', 'student-pending-teacher'],
      ['pageId=page-a&blockId=h-top&kind=check', 'owner-b'],
      ['pageId=page-b&blockId=h-top&kind=check', 'owner-1'],
      ['pageId=nope&blockId=h-top&kind=check', 'owner-1'],
      ['blockId=h-top&kind=check', 'owner-1'],
    ] as const) {
      answers.push(await call(handleSectionsGet(get(query, user), deps)));
    }
    for (const answer of answers) {
      expect(answer.status).toBe(404);
      expect(answer.body).toEqual(answers[0]!.body);
    }
    // Refused before the document or the list is read, and nothing is logged.
    expect(calls.loadReaderBlocks).toBe(0);
    expect(calls.sectionActivity).toEqual([]);
    expect(calls.audit).toEqual([]);
  });

  test('a block that is not a checkable heading in the page is 400 NO_SUCH_SECTION, nothing read or logged', async () => {
    const { deps, calls } = makeDeps();
    for (const blockId of ['h-plain', 'solo', 'p-outer', 'nope']) {
      const res = await call(
        handleSectionsGet(get(`pageId=page-a&blockId=${blockId}&kind=check`, 'owner-1'), deps)
      );
      expect(res.status, blockId).toBe(400);
      expect(res.body).toEqual({ error: 'No such section on this page', code: 'NO_SUCH_SECTION' });
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
    expect(calls.sectionActivity).toEqual([]);
    expect(calls.audit).toEqual([]);
  });

  test('a malformed block id or an unknown kind is 400 before the document is read', async () => {
    const { deps, calls } = makeDeps();
    for (const query of [
      'pageId=page-a&blockId=bad%20id&kind=check',
      'pageId=page-a&blockId=h-top&kind=checks',
      'pageId=page-a&blockId=h-top&kind=',
    ]) {
      const res = await call(handleSectionsGet(get(query, 'owner-1'), deps));
      expect(res.status, query).toBe(400);
      expect(res.body).toEqual({ error: 'Invalid request' });
    }
    expect(calls.loadReaderBlocks).toBe(0);
    expect(calls.sectionActivity).toEqual([]);
  });

  test('kind=unlock is the default list, unchanged', async () => {
    const { deps } = makeDeps();
    const plain = await call(handleSectionsGet(get('pageId=page-a&blockId=solo', 'owner-1'), deps));
    const named = await call(
      handleSectionsGet(get('pageId=page-a&blockId=solo&kind=unlock', 'owner-1'), deps)
    );
    expect(named.status).toBe(200);
    expect(named.body).toEqual(plain.body);
    expect(named.body).not.toHaveProperty('checks');
  });

  test('anonymous → 401', async () => {
    const { deps } = makeDeps();
    const res = await call(handleSectionsGet(get('pageId=page-a&blockId=h-top&kind=check'), deps));
    expect(res.status).toBe(401);
  });

  test('a HEAD request answers the same and writes no VIEW row', async () => {
    const { deps, calls } = makeDeps();
    const res = await handleSectionsGet(
      get('pageId=page-a&blockId=h-top&kind=check', 'teacher-1', { method: 'HEAD' }),
      deps
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(calls.audit).toEqual([]);
  });

  test('an impersonated view records who was viewing as the staff member', async () => {
    const { deps, calls } = makeDeps();
    await handleSectionsGet(
      get('pageId=page-a&blockId=h-top&kind=check', 'teacher-1', { impersonatedBy: 'admin-9' }),
      deps
    );
    expect(calls.audit).toHaveLength(1);
    expect((calls.audit[0] as { data: Record<string, unknown> }).data).toEqual({
      tool: 'page_section_checks',
      via: 'web',
      page_id: 'page-a',
      block_id: 'h-top',
      impersonated_by: 'admin-9',
    });
  });

  test('UNPUBLISHED classroom: the list is the owner’s only', async () => {
    const { deps } = makeDeps();
    const teacher = await call(
      handleSectionsGet(get('pageId=page-unpublished&blockId=h-top&kind=check', 'teacher-1'), deps)
    );
    expect(teacher.status).toBe(403);
    expect(teacher.body).toMatchObject({ code: 'CLASSROOM_UNPUBLISHED' });
    const owner = await call(
      handleSectionsGet(get('pageId=page-unpublished&blockId=h-top&kind=check', 'owner-1'), deps)
    );
    expect(owner.status).toBe(200);
  });

  test('parseSectionListKind: unlock by default, check, nothing else', () => {
    expect(parseSectionListKind(null)).toBe('unlock');
    expect(parseSectionListKind('unlock')).toBe('unlock');
    expect(parseSectionListKind('check')).toBe('check');
    for (const raw of ['', 'checks', 'unlocks', 'CHECK', 'check ']) {
      expect(parseSectionListKind(raw), raw).toBeNull();
    }
  });
});

test.describe('sectionStatsFor (the loader’s chip counts)', () => {
  const counter = <T>(value: T) => {
    const fn = async () => {
      fn.calls++;
      return value;
    };
    fn.calls = 0;
    return fn;
  };
  const UNLOCKS = { students: 3, unlocks: { solo: 2 } };
  const CHECKS = { students: 3, checks: { 'h-top': 1 } };

  test('both kinds on the page: both counts, one shape', async () => {
    const unlockCounts = counter(UNLOCKS);
    const checkCounts = counter(CHECKS);
    expect(await sectionStatsFor(fixture(), { unlockCounts, checkCounts })).toEqual({
      students: 3,
      unlocks: { solo: 2 },
      checks: { 'h-top': 1 },
    });
    expect(unlockCounts.calls).toBe(1);
    expect(checkCounts.calls).toBe(1);
  });

  test('both are asked for at once', async () => {
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const pending = sectionStatsFor(fixture(), {
      unlockCounts: async () => {
        started.push('unlocks');
        await gate;
        return UNLOCKS;
      },
      checkCounts: async () => {
        started.push('checks');
        await gate;
        return CHECKS;
      },
    });
    await Promise.resolve();
    expect(started.sort()).toEqual(['checks', 'unlocks']);
    release();
    expect(await pending).not.toBeNull();
  });

  test('only checkable headings: tick counts only, unlocks never read', async () => {
    const unlockCounts = counter(UNLOCKS);
    const checkCounts = counter(CHECKS);
    const blocks = [fixture()[0], fixture()[1]];
    expect(await sectionStatsFor(blocks, { unlockCounts, checkCounts })).toEqual({
      students: 3,
      unlocks: {},
      checks: { 'h-top': 1 },
    });
    expect(unlockCounts.calls).toBe(0);
  });

  test('only locked sections: unlock counts only, checks never read', async () => {
    const unlockCounts = counter(UNLOCKS);
    const checkCounts = counter(CHECKS);
    const blocks = [
      { id: 'solo', type: 'lockedSection', props: { title: 'T' }, children: [] },
      { id: 'h-plain', type: 'heading', props: { level: 2 }, content: text('x'), children: [] },
    ];
    expect(await sectionStatsFor(blocks, { unlockCounts, checkCounts })).toEqual({
      students: 3,
      unlocks: { solo: 2 },
      checks: {},
    });
    expect(checkCounts.calls).toBe(0);
  });

  test('neither: null, nothing read', async () => {
    const unlockCounts = counter(UNLOCKS);
    const checkCounts = counter(CHECKS);
    const blocks = [{ id: 'p', type: 'paragraph', content: text('x'), children: [] }];
    expect(await sectionStatsFor(blocks, { unlockCounts, checkCounts })).toBeNull();
    expect(await sectionStatsFor('<p>html</p>', { unlockCounts, checkCounts })).toBeNull();
    expect(unlockCounts.calls + checkCounts.calls).toBe(0);
  });

  test('a count the service could not scope to the page: null', async () => {
    expect(
      await sectionStatsFor(fixture(), {
        unlockCounts: async () => UNLOCKS,
        checkCounts: async () => null,
      })
    ).toBeNull();
  });
});

// ── Loader and site: where the redaction sits ──────────────────────────────

test.describe('the page loader', () => {
  const LOADER = source('../../app/routes/$classroomSlug.$pageId/route.server.ts');
  const loaderBody = LOADER.slice(
    LOADER.indexOf('export const loader'),
    LOADER.indexOf('export const action')
  );

  test('redacts before anything is derived from the document', () => {
    const redact = loaderBody.indexOf('viewerContent = documentForReader(viewerContent');
    expect(redact).toBeGreaterThan(0);
    // After the content is final (the HTML migration and the empty fallback)…
    expect(redact).toBeGreaterThan(
      loaderBody.indexOf("viewerContent = [{ type: 'paragraph', content: [] }];")
    );
    // …and before every consumer of it.
    for (const consumer of [
      'await resolveDocumentAssets(',
      'previewBlockChanges(',
      'sectionStatsFor(viewerContent',
      '    content: reader ? null : viewerContent,',
    ]) {
      const at = loaderBody.indexOf(consumer);
      expect(at, consumer).toBeGreaterThan(redact);
    }
    // The reader payload strips them itself, first, before anything else reads
    // the document (leak cases: reader-payload.spec.ts).
    const BUILDER = source('../../app/utils/readerPayload.server.ts');
    const builderBody = BUILDER.slice(BUILDER.indexOf('export async function buildReaderPayload'));
    const strip = builderBody.indexOf('const sectioned = documentForReader(stored');
    expect(strip).toBeGreaterThan(0);
    for (const consumer of [
      'linkedPageIds(sectioned)',
      'redactDocumentForViewer(sectioned',
      'deps.resolveAssets(ctx, normalizeCodeBlockContent(sectioned)',
      'await deps.loadMediaDownloads(classroom.id, finalBlocks',
      'describeBlocks(finalBlocks)',
    ]) {
      expect(builderBody.indexOf(consumer), consumer).toBeGreaterThan(strip);
    }
    // Reveal-all and edit come from the one shared reader rule.
    expect(loaderBody).toContain('const canEdit = sectionViewer.canEditAnyState;');
    expect(loaderBody).toContain('const revealAll = sectionViewer.revealAll;');
    // Drafts: OWNER/TEACHER/ASSISTANT in any invite state (locked bodies still follow revealAll).
    expect(loaderBody).toContain('if (page.is_draft && !sectionViewer.canViewDrafts) {');
  });

  test('one membership read, run with this reader’s own state; stats for activity viewers', () => {
    expect(loaderBody.match(/pageSections\.sectionViewer\(/g)).toHaveLength(1);
    expect(loaderBody).not.toContain('findClassroomRole(');
    expect(loaderBody).toMatch(
      /await Promise\.all\(\[\s*ClassmojiService\.pageSections\.sectionViewer/
    );
    expect(loaderBody).toContain('pageId: page.id,\n          userId: authData.userId,');
    // Counts for activity viewers only, from the redacted document.
    expect(loaderBody).toMatch(
      /sectionViewer\.canSeeActivity && classroomOpen\s*\?\s*sectionStatsFor\(viewerContent, \{/
    );
    // The verified page row, so the service skips the page re-query.
    expect(loaderBody).toContain(
      'const statsPage = { id: page.id, classroom_id: page.classroom_id };'
    );
    expect(loaderBody).toContain(
      'unlockCounts: () => ClassmojiService.pageSections.unlockCounts({ page: statsPage }),'
    );
    expect(loaderBody).toContain(
      'checkCounts: () => ClassmojiService.pageSections.checkCounts({ page: statsPage }),'
    );
    expect(loaderBody).toContain(
      'sectionStats: sectionStatsPending ? await sectionStatsPending : null,'
    );
  });

  test('the raw source link is only for reveal-all readers', () => {
    expect(loaderBody).toMatch(/source_url:\s*revealAll && repoName/);
  });

  test('every response is private and uncached', () => {
    expect(LOADER).toMatch(/export const headers = /);
    expect(LOADER).toContain('SECTION_NO_STORE_HEADERS');
  });

  test('a sign-in link goes only to a signed-out reader', () => {
    // `url`, React Router's normalized one: `request.url` is the `.data` fetch
    // on a client-side navigation, not the page.
    // Built by the reader payload for a viewer the loader passes only when
    // signed in.
    expect(loaderBody).toContain('signInUrl: () => signInUrlFor(url.href),');
    expect(loaderBody).toMatch(/const readerViewer: ReaderViewer \| null = authData\?\.userId/);
    expect(source('../../app/utils/readerPayload.server.ts')).toContain(
      'signInUrl: viewer ? null : input.signInUrl(),'
    );
  });
});

test.describe('signInUrlFor', () => {
  test('the webapp sign-in page, redirect naming the page', () => {
    const previous = process.env.WEBAPP_URL;
    process.env.WEBAPP_URL = 'https://app.example';
    try {
      expect(signInUrlFor('https://pages.example/cs52/page-a?theme=dark')).toBe(
        'https://app.example?redirect=https%3A%2F%2Fpages.example%2Fcs52%2Fpage-a%3Ftheme%3Ddark'
      );
    } finally {
      if (previous === undefined) delete process.env.WEBAPP_URL;
      else process.env.WEBAPP_URL = previous;
    }
  });
});

test.describe('the class site', () => {
  const RENDER = source('../../app/site/pageRender.server.ts');
  const body = RENDER.slice(RENDER.indexOf('export async function buildSitePayload'));

  // CHANGED with the reader island: the site no longer redacts and renders on
  // its own. Its document goes through the shared builder, which removes the
  // locked bodies this viewer may not see before assets, downloads or links
  // read it (readerPayload.server.ts); a non-member viewer is null, so every
  // body is removed for them (site-reader.spec.ts runs the real loaders).
  test('the site hands the stored document to the shared builder with its own viewer', () => {
    expect(body).toContain(
      'const readerViewer = await siteReaderViewer(viewer, page, site.classroom);'
    );
    expect(body).toContain('return buildReaderPayload(');
    expect(body).toContain('viewer: readerViewer,');
    // The only other use of the stored blocks: the description, from the
    // locked-stripped document.
    expect(RENDER).toContain(
      "return describeBlocks(content.format === 'json' ? documentForSite(content.blocks) : []);"
    );
  });

  test('the staff _render/page view does not go through the site path', () => {
    const view = source('../../app/utils/pageView.server.ts');
    expect(view).not.toContain('renderPageForViewer');
    expect(view).not.toContain('documentForSite');
  });

  test('documentForSite closes every locked section and is non-mutating', () => {
    const doc = fixture();
    const before = JSON.stringify(doc);
    const out = documentForSite(doc);
    const serialized = JSON.stringify(out);
    for (const secret of SECRETS) expect(serialized).not.toContain(secret);
    expect(JSON.stringify(doc)).toBe(before);
    const refs = collectBlockAssetRefs(out).join(' ');
    for (const ref of SECRET_REFS) expect(refs).not.toContain(ref);
    expect(collectMediaDownloadRefs(out)).toEqual([]);
    // No locked section → same document back.
    const plain = [{ id: 'p', type: 'paragraph', content: text('hi') }];
    expect(documentForSite(plain)).toBe(plain);
  });

  // CHANGED: the sign-in link is the same for EVERY non-member (anonymous or
  // signed in), so their payloads are identical; the builder asks for it only
  // when the viewer is null. Through the site interstitial, as before.
  test('the sign-in link is not branched on a session, and goes through the site interstitial', () => {
    expect(body).toContain('signInUrl: () => signInUrl,');
    expect(RENDER).not.toMatch(/viewer\.userId\s*\?/);
    expect(RENDER).toContain('`${context.memberLinkOrigin}${signInPathFor(publicPath)}`');
  });
});

test.describe('the editor schema', () => {
  type SpecWithExtensions = { extensions?: Array<(ctx: { editor: unknown }) => { key?: string }> };
  const extensionKeys = (spec: SpecWithExtensions | undefined) =>
    (spec?.extensions ?? []).map(factory => factory({ editor: null })?.key);

  test('the editor’s locked section carries the edit guard; the shared one does not', async () => {
    const { schema } = await import('~/components/editor/blocks/index.tsx');
    const { editingSchema } = await import('~/components/editor/blocks/editingSchema.ts');
    const editing = editingSchema.blockSpecs as unknown as Record<string, SpecWithExtensions>;
    const shared = schema.blockSpecs as unknown as Record<string, SpecWithExtensions>;
    expect(extensionKeys(editing.lockedSection)).toContain('lockedSectionGuard');
    expect(extensionKeys(shared.lockedSection)).not.toContain('lockedSectionGuard');
  });

  test.describe('in a DOM', () => {
    const g = globalThis as Record<string, unknown>;
    const installed: string[] = [];
    test.beforeAll(() => {
      // Installed for this block only (other specs decide client-vs-server
      // on `window`); see file-block-upload-state.spec.ts.
      const dom = new UntypedJSDOM('<!doctype html><html><body></body></html>');
      for (const key of [
        'window',
        'document',
        'navigator',
        'Node',
        'HTMLElement',
        'Element',
        'MutationObserver',
        'getComputedStyle',
        'DocumentFragment',
        'Text',
      ]) {
        if (g[key] !== undefined) continue;
        g[key] = key === 'window' ? dom.window : (dom.window as Record<string, unknown>)[key];
        installed.push(key);
      }
    });
    test.afterAll(() => {
      for (const key of installed) delete g[key];
    });

    test('a checkable heading gets the author’s badge, named, outside the heading text', async () => {
      const { editingSchema } = await import('~/components/editor/blocks/editingSchema.ts');
      const spec = editingSchema.blockSpecs.heading as unknown as {
        implementation: {
          render: (
            block: unknown,
            editor: unknown
          ) => { dom: HTMLElement; contentDOM?: HTMLElement };
        };
      };
      const heading = (checkable?: boolean) => ({
        id: 'h',
        type: 'heading',
        props: {
          level: 2,
          isToggleable: false,
          textColor: 'default',
          backgroundColor: 'default',
          textAlignment: 'left',
          ...(checkable ? { checkable } : {}),
        },
        content: [],
        children: [],
      });
      const editor = { isEditable: true, schema: editingSchema };
      const on = spec.implementation.render(heading(true), editor);
      const badge = on.dom.querySelector('.pg-checkable-badge');
      expect(badge?.getAttribute('role')).toBe('img');
      expect(badge?.getAttribute('aria-label')).toBe('Checkable section');
      expect(badge?.getAttribute('title')).toBe('Checkable section');
      expect(on.contentDOM?.contains(badge as Node)).toBe(false);
      const off = spec.implementation.render(heading(), editor);
      expect(off.dom.querySelector('.pg-checkable-badge')).toBeNull();
    });

    test('a checkable heading node view carries one chip slot, outside the text and ignored by the editor', async () => {
      const { editingSchema } = await import('~/components/editor/blocks/editingSchema.ts');
      const { createEditorHeadingSpec } =
        await import('~/components/editor/blocks/checkableBadge.ts');
      const { doneChipSlots } = await import('~/components/editor/blocks/doneChipSlots.ts');
      type View = {
        dom: HTMLElement;
        contentDOM?: HTMLElement;
        ignoreMutation?: (m: { type: string; target: Node }) => boolean;
        stopEvent?: (event: Event) => boolean;
        destroy?: () => void;
      };
      // The wrapped render itself, as BlockNote's node view calls it (the
      // schema's `implementation.render` is its serializer entry, always "dom").
      const spec = createEditorHeadingSpec() as unknown as {
        implementation: { render: (this: unknown, block: unknown, editor: unknown) => View };
      };
      const heading = (id: string, checkable?: boolean) => ({
        id,
        type: 'heading',
        props: {
          level: 2,
          isToggleable: false,
          textColor: 'default',
          backgroundColor: 'default',
          textAlignment: 'left',
          ...(checkable ? { checkable } : {}),
        },
        content: [],
        children: [],
      });
      const editor = { isEditable: true, schema: editingSchema };
      const asNodeView = {
        renderType: 'nodeView',
        blockContentDOMAttributes: {},
        props: undefined,
      };
      const asDom = { renderType: 'dom', blockContentDOMAttributes: {}, props: undefined };
      const render = spec.implementation.render;

      const view = render.call(asNodeView, heading('h-1', true), editor);
      const slots = view.dom.querySelectorAll<HTMLElement>('.pg-done-chip-slot');
      expect(slots).toHaveLength(1);
      const slot = slots[0]!;
      expect(slot.getAttribute('contenteditable')).toBe('false');
      expect(slot.dataset.blockId).toBe('h-1');
      expect(slot.childNodes).toHaveLength(0);
      expect(view.contentDOM?.contains(slot)).toBe(false);
      expect(doneChipSlots(editor).map(entry => [entry.blockId, entry.element])).toEqual([
        ['h-1', slot],
      ]);

      // What React draws inside the slot is not the editor's to watch or handle.
      const chip = document.createElement('button');
      slot.appendChild(chip);
      expect(view.ignoreMutation?.({ type: 'childList', target: slot })).toBe(true);
      expect(view.ignoreMutation?.({ type: 'attributes', target: chip })).toBe(true);
      expect(view.ignoreMutation?.({ type: 'characterData', target: view.contentDOM! })).toBe(
        false
      );
      const event = (target: Node) => ({ type: 'mousedown', target }) as unknown as Event;
      expect(view.stopEvent?.(event(chip))).toBe(true);
      expect(view.stopEvent?.({ type: 'drop', target: chip } as unknown as Event)).toBe(false);
      expect(view.stopEvent?.({ type: 'dragover', target: chip } as unknown as Event)).toBe(false);
      expect(view.stopEvent?.(event(view.contentDOM!))).toBe(false);

      view.destroy?.();
      expect(doneChipSlots(editor)).toEqual([]);
      expect(slot.isConnected).toBe(false);

      // The serializer's render ("dom", also the schema's own entry) and a
      // plain heading get no slot and register nothing.
      const serialized = render.call(asDom, heading('h-2', true), editor);
      expect(serialized.dom.querySelector('.pg-done-chip-slot')).toBeNull();
      const schemaSpec = editingSchema.blockSpecs.heading as unknown as {
        implementation: { render: (block: unknown, editor: unknown) => View };
      };
      const viaSchema = schemaSpec.implementation.render(heading('h-4', true), editor);
      expect(viaSchema.dom.querySelector('.pg-checkable-badge')).not.toBeNull();
      expect(viaSchema.dom.querySelector('.pg-done-chip-slot')).toBeNull();
      const plain = render.call(asNodeView, heading('h-3'), editor);
      expect(plain.dom.querySelector('.pg-done-chip-slot')).toBeNull();
      expect(doneChipSlots(editor)).toEqual([]);
    });

    test('chip slots are per editor, and listeners hear once per batch', async () => {
      const { doneChipSlots, registerDoneChipSlot, subscribeDoneChipSlots } =
        await import('~/components/editor/blocks/doneChipSlots.ts');
      const a = {};
      const b = {};
      let heard = 0;
      const unsubscribe = subscribeDoneChipSlots(a, () => heard++);
      const one = registerDoneChipSlot(a, 'x', document.createElement('span'));
      const two = registerDoneChipSlot(a, 'x', document.createElement('span'));
      registerDoneChipSlot(b, 'y', document.createElement('span'));
      const snapshot = doneChipSlots(a);
      expect(snapshot.map(slot => slot.blockId)).toEqual(['x', 'x']);
      // One block, two node views for a moment: distinct keys.
      expect(new Set(snapshot.map(slot => slot.key)).size).toBe(2);
      expect(doneChipSlots(a)).toBe(snapshot);
      expect(heard).toBe(0);
      await Promise.resolve();
      expect(heard).toBe(1);
      one();
      one();
      two();
      await Promise.resolve();
      expect(heard).toBe(2);
      expect(doneChipSlots(a)).toEqual([]);
      expect(doneChipSlots(b).map(slot => slot.blockId)).toEqual(['y']);
      unsubscribe();
    });

    test('the title field: Enter goes into the body, Backspace/Delete stay in the field', async () => {
      const { titleKeyAction, enterLockedSectionBody } =
        await import('~/components/editor/blocks/LockedSectionBlock.tsx');
      expect(titleKeyAction('Enter')).toBe('enter-body');
      expect(titleKeyAction('Backspace')).toBe('keep');
      expect(titleKeyAction('Delete')).toBe('keep');
      expect(titleKeyAction('a')).toBeNull();
      expect(titleKeyAction('ArrowDown')).toBeNull();

      const calls: unknown[][] = [];
      let children: Array<{ id: string }> = [];
      const editor = {
        isEditable: true,
        updateBlock: (id: string, update: unknown) => {
          calls.push(['updateBlock', id, update]);
          children = [{ id: 'new-p' }];
        },
        getBlock: (id: string) => ({ id, children }),
        setTextCursorPosition: (id: string, placement?: 'start' | 'end') =>
          calls.push(['cursor', id, placement]),
        focus: () => calls.push(['focus']),
      };
      // No body yet: an empty first line is added and the cursor goes there.
      enterLockedSectionBody(editor, 'L');
      expect(calls).toEqual([
        ['updateBlock', 'L', { children: [{ type: 'paragraph' }] }],
        ['focus'],
        ['cursor', 'new-p', 'start'],
      ]);
      // A body: straight to its first block, nothing added.
      calls.length = 0;
      enterLockedSectionBody(editor, 'L');
      expect(calls).toEqual([['focus'], ['cursor', 'new-p', 'start']]);
    });
  });
});

test.describe('the staff chips', () => {
  const stats = {
    students: 12,
    unlocks: { solo: 4 },
    checks: { 'h-top': 7, 'h-zero': 0 },
  };

  test('counts per kind, own keys only, 0 when absent', () => {
    expect(activityCount(stats, 'check', 'h-top')).toBe(7);
    expect(activityCount(stats, 'check', 'h-zero')).toBe(0);
    expect(activityCount(stats, 'check', 'h-new')).toBe(0);
    expect(activityCount(stats, 'check', 'solo')).toBe(0);
    expect(activityCount(stats, 'unlock', 'solo')).toBe(4);
    expect(activityCount(stats, 'unlock', 'h-top')).toBe(0);
    expect(activityCount(stats, 'check', 'constructor')).toBe(0);
    expect(activityCount(stats, 'check', '__proto__')).toBe(0);
  });

  test('labels and the list URL', () => {
    expect(activityLabel('check', 7, 12)).toBe('Done by 7 of 12');
    expect(activityLabel('unlock', 0, 12)).toBe('Unlocked by 0 of 12');
    expect(ACTIVITY_COPY.check.emptyTitle).toBe('No one yet');
    expect(ACTIVITY_COPY.check.emptyText).toBe('Students who mark this section done appear here.');
    expect(ACTIVITY_COPY.unlock.emptyTitle).toBe('No unlocks yet');
    expect(activityListUrl('page-a', 'h-top', 'check')).toBe(
      '/api/page-sections?pageId=page-a&blockId=h-top&kind=check'
    );
    expect(activityListUrl('page-a', 'solo', 'unlock')).toBe(
      '/api/page-sections?pageId=page-a&blockId=solo&kind=unlock'
    );
  });

  test('the list reads its own kind, newest first, and drops malformed rows', () => {
    const body = {
      students: 12,
      checks: [
        { userId: 'u1', name: 'A', login: 'a', avatarUrl: null, checkedAt: '2026-10-12T10:00:00Z' },
        { userId: 'u2', name: null, login: 'b', avatarUrl: 'x', checkedAt: '2026-10-12T12:00:00Z' },
        { userId: 'u3', name: 'C', checkedAt: null },
        { name: 'no id', checkedAt: '2026-10-12T12:00:00Z' },
        'junk',
      ],
      unlocks: [{ userId: 'u9', unlockedAt: '2026-10-12T13:00:00Z' }],
    };
    expect(parseActivityList('check', body)).toEqual({
      students: 12,
      people: [
        { userId: 'u2', name: null, login: 'b', avatarUrl: 'x', at: '2026-10-12T12:00:00Z' },
        { userId: 'u1', name: 'A', login: 'a', avatarUrl: null, at: '2026-10-12T10:00:00Z' },
      ],
    });
    expect(parseActivityList('unlock', body).people.map(p => p.userId)).toEqual(['u9']);
    expect(parseActivityList('check', null)).toEqual({ students: 0, people: [] });
  });

  test('"not a section in the saved page" is an empty list, any other failure is not', () => {
    expect(isNoSuchSection(400, { error: 'x', code: 'NO_SUCH_SECTION' })).toBe(true);
    expect(isNoSuchSection(400, { error: 'Invalid request' })).toBe(false);
    expect(isNoSuchSection(404, { code: 'NO_SUCH_SECTION' })).toBe(false);
    expect(isNoSuchSection(400, null)).toBe(false);
  });
});

test.describe('the tick box gutter', () => {
  // JSDOM has no layout: each element's left edge is given by `data-left`.
  const page = (html: string) => {
    const doc = parse(html);
    for (const el of Array.from(doc.querySelectorAll<HTMLElement>('*'))) {
      const left = Number(el.dataset.left ?? 0);
      const size = el.dataset.collapsed === 'true' ? 0 : 100;
      el.getBoundingClientRect = () =>
        ({ left, top: 0, right: left + size, bottom: size, width: size, height: size }) as DOMRect;
    }
    return doc;
  };
  const heading = (left: number, extra = '') =>
    `<div class="bn-block-content" data-content-type="heading" data-checkable="true" data-left="${left}" ${extra}>` +
    `<h2>Title</h2><button class="pg-section-check"></button></div>`;

  test('the clip edge is the right-most clipping ancestor, or the window edge', () => {
    const doc = page(
      `<div style="overflow-x: hidden" data-left="40"><div data-left="300">` +
        `<div style="overflow-x: auto" data-left="240"><div id="viewer" data-left="250">${heading(264)}</div></div>` +
        `</div></div>`
    );
    const content = doc.querySelector('.bn-block-content')!;
    expect(clipLeftOf(content)).toBe(240);
    // No clipping ancestor (the page alone in a frame): the window's edge.
    expect(clipLeftOf(page(heading(24)).querySelector('.bn-block-content')!)).toBe(0);
  });

  test('inline when a shown box has less room than the gutter needs', () => {
    expect(sectionCheckLayout(page(`<div>${heading(24)}</div>`).body)).toBe('inline');
    expect(sectionCheckLayout(page(`<div>${heading(SECTION_CHECK_GUTTER)}</div>`).body)).toBe(
      'gutter'
    );
    // The room is counted from the clipping pane, not the window.
    const pane = (left: number) =>
      page(`<div style="overflow-x: auto" data-left="240">${heading(left)}</div>`).body;
    expect(sectionCheckLayout(pane(264))).toBe('inline');
    expect(sectionCheckLayout(pane(354))).toBe('gutter');
    // One tight heading puts every box inline.
    expect(sectionCheckLayout(page(heading(300) + heading(20)).body)).toBe('inline');
  });

  test('a step heading needs room for the circle too', () => {
    const step = (left: number) =>
      page(
        `<div>${heading(left, '').replace('data-checkable="true"', 'data-checkable="true" data-step="true" data-level="2"')}</div>`
      ).body;
    // 38px is enough for a plain heading and not for a step: its box sits 78px out.
    expect(sectionCheckLayout(step(SECTION_CHECK_GUTTER))).toBe('inline');
    expect(sectionCheckLayout(step(SECTION_CHECK_GUTTER_STEP))).toBe('gutter');
    // A step prop on an H3 is not a step: the plain gutter will do.
    const deep = page(
      `<div>${heading(SECTION_CHECK_GUTTER).replace('data-checkable="true"', 'data-checkable="true" data-step="true" data-level="3"')}</div>`
    ).body;
    expect(sectionCheckLayout(deep)).toBe('gutter');
  });

  test('hidden boxes and collapsed headings are not measured', () => {
    expect(sectionCheckLayout(page(heading(20).replace('<button ', '<button hidden ')).body)).toBe(
      null
    );
    expect(sectionCheckLayout(page(heading(20, 'data-collapsed="true"')).body)).toBe(null);
    expect(sectionCheckLayout(page(heading(300) + heading(20, 'data-collapsed="true"')).body)).toBe(
      'gutter'
    );
    expect(sectionCheckLayout(page('<p>No checkable headings</p>').body)).toBe(null);
  });

  test('the inline layout is keyed on the measured attribute, not the viewport width', () => {
    const css = source('../../app/styles/page-sections.css');
    expect(css).not.toMatch(/@media \(max-width: 640px\)/);
    expect(css).toContain(".pg-reader-sections[data-section-checks='inline'] .pg-section-check {");
  });
});

// ── Student check lists (personal check list items) ────────────────────────
//
// The fixture plus a student check list at the top level (two personal items
// and a plain one) and a personal item inside the outer locked section.

const listItem = (id: string, value: string, props: Record<string, unknown> = {}) => ({
  id,
  type: 'checkListItem',
  props: { checked: false, ...props },
  content: text(value),
  children: [],
});

function listFixture() {
  const doc = fixture() as Array<Record<string, unknown>>;
  doc.splice(
    2,
    0,
    listItem('item-1', 'Install Node', { personal: true, checked: true }),
    listItem('item-2', 'Clone the repo', { personal: true }),
    listItem('item-plain', 'Plain item', { checked: true })
  );
  const outer = (
    (doc.find(block => block.id === 'cols')!.children as Array<{ children: unknown[] }>)[0]
      .children as Array<{ id: string; children: unknown[] }>
  ).find(block => block.id === 'outer')!;
  outer.children.push(listItem('item-in-outer', 'Hidden step', { personal: true }));
  return doc;
}

test.describe('student check lists: targets', () => {
  test('check/uncheck accept personal items; unlock and the staff list do not', () => {
    const doc = listFixture();
    expect(sectionTargetValid(doc, 'item-1', 'check')).toBe(true);
    expect(sectionTargetValid(doc, 'item-2', 'uncheck')).toBe(true);
    expect(sectionTargetValid(doc, 'item-plain', 'check')).toBe(false);
    expect(sectionTargetValid(doc, 'item-1', 'unlock')).toBe(false);
    expect(checkableHeadingTargetValid(doc, 'h-top')).toBe(true);
    expect(checkableHeadingTargetValid(doc, 'item-1')).toBe(false);
    expect(checkableHeadingTargetValid(doc, 'nope')).toBe(false);
  });
});

test.describe('student check lists: POST /api/page-sections', () => {
  const send = (deps: PageSectionsDeps<Page>, blockId: string, user: string, intent = 'check') =>
    call(handleSectionsPost(post({ pageId: 'page-a', blockId, intent }, { user }), deps));

  test('a personal item is ticked and unticked like a checkable heading, audited the same way', async () => {
    const { deps, calls } = makeDeps({ loadReaderBlocks: async () => listFixture() });
    const on = await send(deps, 'item-1', 'student-1');
    expect(on.status).toBe(200);
    expect(on.body).toEqual({ ok: true, checked: true });
    const off = await send(deps, 'item-1', 'student-1', 'uncheck');
    expect(off.body).toEqual({ ok: true, checked: false });
    expect(calls.setChecked).toEqual([
      { pageId: 'page-a', userId: 'student-1', blockId: 'item-1', checked: true },
      { pageId: 'page-a', userId: 'student-1', blockId: 'item-1', checked: false },
    ]);
    expect(calls.audit).toEqual([
      expect.objectContaining({
        userId: 'student-1',
        classroomId: CLASS_A,
        action: 'CREATE',
        data: {
          tool: 'page_section_check',
          via: 'web',
          page_id: 'page-a',
          block_id: 'item-1',
          checked: true,
        },
      }),
      expect.objectContaining({ action: 'DELETE' }),
    ]);
  });

  test('a plain item and an item in a body the student has not unlocked answer like no block at all', async () => {
    const { deps, calls } = makeDeps({ loadReaderBlocks: async () => listFixture() });
    const bogus = await send(deps, 'nope', 'student-1');
    for (const blockId of ['item-plain', 'item-in-outer']) {
      const res = await send(deps, blockId, 'student-1');
      expect(res.status, blockId).toBe(400);
      expect(res.body, blockId).toEqual(bogus.body);
    }
    expect(calls.setChecked).toEqual([]);
    expect(calls.audit).toEqual([]);

    // Unlocked by this student: reachable for them, still not for another.
    expect((await send(deps, 'outer', 'student-1', 'unlock')).status).toBe(200);
    expect((await send(deps, 'item-in-outer', 'student-1')).status).toBe(200);
    expect((await send(deps, 'item-in-outer', 'student-2')).status).toBe(400);
  });

  test('the teaching team reaches an item inside a locked body (whole document)', async () => {
    const { deps } = makeDeps({ loadReaderBlocks: async () => listFixture() });
    expect((await send(deps, 'item-in-outer', 'ta-1')).status).toBe(200);
  });

  test('student A’s tick is written as A’s row only', async () => {
    const { deps, calls } = makeDeps({ loadReaderBlocks: async () => listFixture() });
    await send(deps, 'item-2', 'student-1');
    await send(deps, 'item-2', 'student-2');
    expect(calls.setChecked.map(c => (c as { userId: string }).userId)).toEqual([
      'student-1',
      'student-2',
    ]);
  });
});

test.describe('student check lists: the staff list and the chip counts', () => {
  test('GET kind=check refuses a personal item exactly like any other non-heading', async () => {
    const { deps, calls } = makeDeps({ loadReaderBlocks: async () => listFixture() });
    for (const blockId of ['item-1', 'item-plain', 'item-in-outer']) {
      const res = await call(
        handleSectionsGet(get(`pageId=page-a&blockId=${blockId}&kind=check`, 'owner-1'), deps)
      );
      expect(res.status, blockId).toBe(400);
      expect(res.body).toEqual({ error: 'No such section on this page', code: 'NO_SUCH_SECTION' });
    }
    expect(calls.sectionActivity).toEqual([]);
    expect(calls.audit).toEqual([]);
  });

  test('sectionStatsFor leaves check list items out of the heading counts', async () => {
    const stats = await sectionStatsFor(listFixture(), {
      unlockCounts: async () => ({ students: 3, unlocks: {} }),
      checkCounts: async () => ({
        students: 3,
        checks: { 'h-top': 2, 'item-1': 3, 'item-plain': 1, 'item-in-outer': 1, gone: 1 },
      }),
    });
    expect(stats?.checks).toEqual({ 'h-top': 2, gone: 1 });
  });

  test('a page with only a student check list asks for no counts', async () => {
    let asked = 0;
    const stats = await sectionStatsFor([listItem('i', 'x', { personal: true })], {
      unlockCounts: async () => (asked++, { students: 1, unlocks: {} }),
      checkCounts: async () => (asked++, { students: 1, checks: { i: 1 } }),
    });
    expect(stats).toBeNull();
    expect(asked).toBe(0);
  });
});

test.describe('student check lists: viewer, editor, slash menu', () => {
  const g = globalThis as Record<string, unknown>;
  const installed: string[] = [];
  test.beforeAll(() => {
    const dom = new UntypedJSDOM('<!doctype html><html><body></body></html>');
    for (const key of [
      'window',
      'document',
      'navigator',
      'Node',
      'HTMLElement',
      'Element',
      'MutationObserver',
      'getComputedStyle',
      'DocumentFragment',
      'Text',
      'Event',
    ]) {
      if (g[key] !== undefined) continue;
      g[key] = key === 'window' ? dom.window : (dom.window as Record<string, unknown>)[key];
      installed.push(key);
    }
  });
  test.afterAll(() => {
    for (const key of installed) delete g[key];
  });

  type View = {
    dom: HTMLElement;
    contentDOM?: HTMLElement;
    ignoreMutation?: (m: { type: string; target: Node; attributeName?: string }) => boolean;
    stopEvent?: (event: Event) => boolean;
    destroy?: () => void;
  };
  const item = (personal?: boolean, checked = false) => ({
    id: 'item-1',
    type: 'checkListItem',
    props: {
      textColor: 'default',
      backgroundColor: 'default',
      textAlignment: 'left',
      checked,
      ...(personal ? { personal } : {}),
    },
    content: text('Install Node'),
    children: [],
  });

  test('personalItemState: the reader’s own state where shown, ticked only when they can tick', async () => {
    const { personalItemState } =
      await import('~/components/viewer/sections/personalCheckListItem.ts');
    const mine = new Set(['a']);
    const can = { showChecks: true, canCheck: true };
    expect(
      personalItemState({ ...can, checked: mine, blockId: 'a', authorChecked: false })
    ).toEqual({ checked: true, interactive: true });
    expect(personalItemState({ ...can, checked: mine, blockId: 'b', authorChecked: true })).toEqual(
      {
        checked: false,
        interactive: true,
      }
    );
    // "View as": the student's state, not the author's, and not tickable.
    const viewAs = { showChecks: true, canCheck: false };
    expect(
      personalItemState({ ...viewAs, checked: mine, blockId: 'a', authorChecked: false })
    ).toEqual({ checked: true, interactive: false });
    expect(
      personalItemState({ ...viewAs, checked: mine, blockId: 'b', authorChecked: true })
    ).toEqual({ checked: false, interactive: false });
    // Not shown: the author's state, disabled.
    const none = { showChecks: false, canCheck: false };
    expect(
      personalItemState({ ...none, checked: mine, blockId: 'a', authorChecked: false })
    ).toEqual({ checked: false, interactive: false });
    expect(
      personalItemState({ ...none, checked: new Set(), blockId: 'b', authorChecked: true })
    ).toEqual({ checked: true, interactive: false });
  });

  test('the viewer hands a personal item’s box to a reader who can tick', async () => {
    const { createPageCheckListItemBlockSpec } = await import('@classmoji/page-schema');
    const { withPersonalCheckbox } =
      await import('~/components/viewer/sections/personalCheckListItem.ts');
    const { sectionStoreFor } = await import('~/components/viewer/sections/sectionCheckbox.ts');
    const spec = createPageCheckListItemBlockSpec() as unknown as {
      implementation: { render: (block: unknown, editor: unknown) => View };
    };
    const editor = { isEditable: false };
    const store = sectionStoreFor(editor);
    const toggled: string[] = [];
    store.set({
      showChecks: false,
      canCheck: false,
      checked: new Set(),
      toggleCheck: id => toggled.push(id),
    });

    // The author ticked it; a reader who cannot tick sees that, disabled.
    const view = withPersonalCheckbox(
      spec.implementation.render(item(true, true), editor) as never,
      item(true, true) as never,
      editor
    ) as View;
    const input = view.dom.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(input.getAttribute('aria-label')).toBe('Install Node');
    expect(input.disabled).toBe(true);
    expect(input.checked).toBe(true);
    expect(view.dom.getAttribute('data-checked')).toBe('true');

    // "View as": the student's state (ticked), disabled; a change event
    // (forced) does not toggle anything and puts the box back.
    store.set({ showChecks: true, checked: new Set(['item-1']) });
    expect(input.disabled).toBe(true);
    expect(input.checked).toBe(true);
    store.set({ checked: new Set() });
    expect(input.checked).toBe(false);
    expect(view.dom.hasAttribute('data-checked')).toBe(false);
    input.checked = true;
    input.dispatchEvent(new (g.window as { Event: typeof Event }).Event('change'));
    expect(toggled).toEqual([]);
    expect(input.checked).toBe(false);

    // A reader who can tick: their own (empty) state, enabled.
    store.set({ canCheck: true });
    expect(input.disabled).toBe(false);
    expect(input.checked).toBe(false);
    expect(view.dom.hasAttribute('data-checked')).toBe(false);

    // Ticking toggles their own state through the store.
    input.checked = true;
    input.dispatchEvent(new (g.window as { Event: typeof Event }).Event('change'));
    expect(toggled).toEqual(['item-1']);
    store.set({ checked: new Set(['item-1']) });
    expect(input.checked).toBe(true);
    expect(view.dom.getAttribute('data-checked')).toBe('true');

    // The reader's state is not a document change; the item's text is.
    expect(
      view.ignoreMutation?.({ type: 'attributes', target: view.dom, attributeName: 'data-checked' })
    ).toBe(true);
    expect(view.ignoreMutation?.({ type: 'attributes', target: input })).toBe(true);
    expect(view.ignoreMutation?.({ type: 'characterData', target: view.contentDOM! })).toBe(false);
    expect(view.stopEvent?.({ type: 'keydown', target: input } as unknown as Event)).toBe(true);
    expect(view.stopEvent?.({ type: 'keydown', target: view.contentDOM } as unknown as Event)).toBe(
      false
    );

    view.destroy?.();
    store.set({ checked: new Set() });
    expect(input.checked).toBe(true); // unsubscribed
  });

  test('a checkable heading’s box: hidden, the student’s state inert ("View as"), or tickable', async () => {
    const { withSectionCheckbox, sectionStoreFor } =
      await import('~/components/viewer/sections/sectionCheckbox.ts');
    const doc = (g.window as { document: Document }).document;
    const editor = {};
    const store = sectionStoreFor(editor);
    const toggled: string[] = [];
    store.set({
      showChecks: false,
      canCheck: false,
      checked: new Set(),
      toggleCheck: id => toggled.push(id),
    });
    const view = withSectionCheckbox(
      { dom: doc.createElement('div') } as never,
      { id: 'h-1', content: text('Setup') },
      editor
    ) as View;
    const box = view.dom.querySelector('.pg-section-check') as HTMLButtonElement;
    const click = () => box.dispatchEvent(new (g.window as { Event: typeof Event }).Event('click'));

    // Nothing drawn: hidden.
    expect(box.hidden).toBe(true);

    // "View as": the student's tick, drawn but inert, no tooltip, the state as its name.
    store.set({ showChecks: true, checked: new Set(['h-1']) });
    expect(box.hidden).toBe(false);
    expect(box.getAttribute('aria-checked')).toBe('true');
    expect(box.disabled).toBe(true);
    expect(box.dataset.tooltip).toBeUndefined();
    expect(box.getAttribute('aria-label')).toBe("'Setup' done");
    click();
    expect(toggled).toEqual([]);
    store.set({ checked: new Set() });
    expect(box.getAttribute('aria-checked')).toBe('false');
    expect(box.getAttribute('aria-label')).toBe("'Setup' not done");

    // A reader who can tick: enabled, the tooltip, and a click toggles.
    store.set({ canCheck: true });
    expect(box.disabled).toBe(false);
    expect(box.dataset.tooltip).toBe('Mark done');
    expect(box.getAttribute('aria-label')).toBe("Mark 'Setup' done");
    click();
    expect(toggled).toEqual(['h-1']);

    view.destroy?.();
    expect(view.dom.querySelector('.pg-section-check')).toBeNull();
  });

  test('the shared item in a read-only editor is BlockNote’s: the author’s state, disabled', async () => {
    // What a plain item, the class site and a reader who cannot tick start from.
    const { createPageCheckListItemBlockSpec } = await import('@classmoji/page-schema');
    const spec = createPageCheckListItemBlockSpec() as unknown as {
      implementation: { render: (block: unknown, editor: unknown) => View };
    };
    const view = spec.implementation.render(item(false, true), { isEditable: false });
    const input = view.dom.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(input.checked).toBe(true);
    expect(input.classList.contains('pg-personal-check')).toBe(false);
    expect(view.dom.getAttribute('data-checked')).toBe('true');
  });

  test('the editor badges a personal item, named, outside its text; a plain item gets none', async () => {
    const { editingSchema } = await import('~/components/editor/blocks/editingSchema.ts');
    const spec = editingSchema.blockSpecs.checkListItem as unknown as {
      implementation: { render: (block: unknown, editor: unknown) => View };
    };
    const editor = { isEditable: true, schema: editingSchema };
    const on = spec.implementation.render(item(true), editor);
    const badge = on.dom.querySelector('.pg-personal-badge');
    expect(badge?.getAttribute('role')).toBe('img');
    expect(badge?.getAttribute('aria-label')).toBe('Students tick their own');
    expect(badge?.getAttribute('title')).toBe('Students tick their own');
    expect(on.contentDOM?.contains(badge as Node)).toBe(false);
    expect(on.dom.getAttribute('data-personal')).toBe('true');
    const off = spec.implementation.render(item(false), editor);
    expect(off.dom.querySelector('.pg-personal-badge')).toBeNull();
  });

  test('the switch sets or clears `personal` on the whole list, in one transaction, never false', async () => {
    const { setCheckListPersonal } = await import('~/components/editor/personalCheckList.ts');
    const doc = [
      { id: 'p', type: 'paragraph', children: [] },
      listItem('a', 'A'),
      { ...listItem('b', 'B'), children: [listItem('b-child', 'Sub')] },
      listItem('c', 'C', { personal: true }),
      { id: 'q', type: 'paragraph', children: [] },
      listItem('d', 'D'),
    ];
    const log: unknown[] = [];
    let depth = 0;
    const editor = {
      document: doc,
      transact<T>(fn: () => T): T {
        log.push('begin');
        depth++;
        try {
          return fn();
        } finally {
          depth--;
          log.push('end');
        }
      },
      updateBlock(id: string, update: unknown) {
        log.push([depth, id, update]);
      },
    };
    expect(setCheckListPersonal(editor, 'b', true)).toEqual(['a', 'b', 'c']);
    expect(log).toEqual([
      'begin',
      [1, 'a', { props: { personal: true } }],
      [1, 'b', { props: { personal: true } }],
      [1, 'c', { props: { personal: true } }],
      'end',
    ]);
    log.length = 0;
    expect(setCheckListPersonal(editor, 'c', false)).toEqual(['a', 'b', 'c']);
    for (const entry of log.slice(1, -1)) {
      const update = (entry as [number, string, { props: Record<string, unknown> }])[2];
      expect('personal' in update.props).toBe(true);
      expect(update.props.personal).toBeUndefined();
    }
    log.length = 0;
    expect(setCheckListPersonal(editor, 'q', true)).toEqual([]);
    expect(log).toEqual([]);
  });

  test('the slash item inserts a check list item with personal: true', async () => {
    const { customSlashMenuItems } = await import('~/components/editor/blocks/index.tsx');
    const student = customSlashMenuItems.find(entry => entry.title === 'Student check list')!;
    const source = student.onItemClick.toString();
    expect(source).toContain("type: 'checkListItem'");
    expect(source).toContain('personal: true');
  });
});

/**
 * A confined launch session (an LMS learner's): on a page of another
 * classroom it is no member at all (404, the viewer never read); on its own
 * classroom's page its confinement reaches the one reader rule, which holds
 * it to STUDENT (`sectionViewer`, pinned in the services' tests).
 */
test.describe('a confined session', () => {
  const confinedDeps = () => {
    const made = makeDeps();
    const getSession = made.deps.getSession;
    made.deps.getSession = async request => {
      const session = await getSession(request);
      const confinedTo = request.headers.get('x-confined');
      return session && confinedTo
        ? { ...session, confined: { classroomId: confinedTo } }
        : session;
    };
    // Every argument the reader rule is called with, confinement included.
    const viewers: unknown[] = [];
    const viewer = made.deps.sectionViewer;
    made.deps.sectionViewer = async args => {
      viewers.push(args);
      return viewer(args);
    };
    return { ...made, viewers };
  };
  const confinedPost = (body: unknown, user: string, classroomId: string) => {
    const req = post(body, { user });
    req.headers.set('x-confined', classroomId);
    return req;
  };
  const confinedGet = (query: string, user: string, classroomId: string) => {
    const req = get(query, user);
    req.headers.set('x-confined', classroomId);
    return req;
  };

  test("a tick on another classroom's page is a 404, and nothing is read or written", async () => {
    const { deps, calls, viewers } = confinedDeps();
    const res = await call(
      handleSectionsPost(
        confinedPost({ pageId: 'page-a', blockId: 'h-top', intent: 'check' }, 'student-1', CLASS_B),
        deps
      )
    );
    expect(res.status).toBe(404);
    expect(viewers).toEqual([]);
    expect(calls.setChecked).toEqual([]);
  });

  test("the staff list of another classroom's page is a 404 for its own owner, confined elsewhere", async () => {
    const { deps, calls, viewers } = confinedDeps();
    const res = await call(
      handleSectionsGet(confinedGet('pageId=page-a&blockId=solo', 'owner-1', CLASS_B), deps)
    );
    expect(res.status).toBe(404);
    expect(viewers).toEqual([]);
    expect(calls.sectionActivity).toEqual([]);
  });

  test('on its own classroom’s page the confinement reaches the reader rule', async () => {
    const { deps, viewers } = confinedDeps();
    const res = await call(
      handleSectionsPost(
        confinedPost({ pageId: 'page-a', blockId: 'h-top', intent: 'check' }, 'student-1', CLASS_A),
        deps
      )
    );
    expect(res.status).toBe(200);
    expect(viewers).toEqual([
      { userId: 'student-1', classroomId: CLASS_A, confined: { classroomId: CLASS_A } },
    ]);
  });

  test('a full session passes no confinement', async () => {
    const { deps, viewers } = confinedDeps();
    await call(
      handleSectionsPost(
        post({ pageId: 'page-a', blockId: 'h-top', intent: 'check' }, { user: 'student-1' }),
        deps
      )
    );
    expect(viewers).toEqual([{ userId: 'student-1', classroomId: CLASS_A, confined: null }]);
  });
});
