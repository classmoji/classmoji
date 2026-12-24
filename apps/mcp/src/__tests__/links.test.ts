/**
 * The `url` the tools hand out (#1232): one address per item, in the tree of
 * the role the call resolved, and no localhost link in production.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canEditDeck,
  classroomLinks,
  classroomUrl,
  deckUrls,
  deckUrlsFor,
  editorSlideLinksHold,
  formStaffUrls,
  formUrl,
  revealHash,
  slidePositions,
} from '../links.ts';

const WEBAPP = 'http://localhost:3000';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('classroomUrl', () => {
  it("opens staff on their own tree's dashboard and a student on the class index", () => {
    expect(classroomUrl('OWNER', 'cs52')).toBe(`${WEBAPP}/admin/cs52/dashboard`);
    expect(classroomUrl('TEACHER', 'cs52')).toBe(`${WEBAPP}/teacher/cs52/dashboard`);
    expect(classroomUrl('ASSISTANT', 'cs52')).toBe(`${WEBAPP}/assistant/cs52/dashboard`);
    expect(classroomUrl('STUDENT', 'cs52')).toBe(`${WEBAPP}/student/cs52`);
  });

  it('never guesses the owner tree for an unknown role', () => {
    expect(classroomUrl(null, 'cs52')).toBe(`${WEBAPP}/student/cs52`);
  });
});

describe('classroomLinks', () => {
  it('links pages, quizzes and assignments in every role’s own tree', () => {
    for (const [role, prefix] of [
      ['OWNER', 'admin'],
      ['TEACHER', 'teacher'],
      ['ASSISTANT', 'assistant'],
      ['STUDENT', 'student'],
    ] as const) {
      const links = classroomLinks(role, 'cs52');
      expect(links.page('p1')).toBe(`${WEBAPP}/${prefix}/cs52/pages/p1`);
      expect(links.quiz('q1')).toBe(`${WEBAPP}/${prefix}/cs52/quizzes/q1`);
      expect(links.assignment({ id: 'a1', type: 'REPO' })).toBe(
        `${WEBAPP}/${prefix}/cs52/assignments/a1`
      );
      expect(links.assignment({ id: 'a2', type: 'QUIZ', quizId: 'q2' })).toBe(
        prefix === 'student'
          ? `${WEBAPP}/student/cs52/assignments?assignment=a2`
          : `${WEBAPP}/${prefix}/cs52/quizzes/q2`
      );
    }
  });

  it('links a file upload assignment to its submissions page in every tree', () => {
    for (const [role, prefix] of [
      ['OWNER', 'admin'],
      ['TEACHER', 'teacher'],
      ['ASSISTANT', 'assistant'],
      ['STUDENT', 'student'],
    ] as const) {
      expect(classroomLinks(role, 'cs52').assignment({ id: 'a4', type: 'SUBMISSION' })).toBe(
        `${WEBAPP}/${prefix}/cs52/handins/a4`
      );
    }
  });

  it('links a form assignment where each tree opens it, and none for an assistant', () => {
    const form = { id: 'a3', type: 'FORM' };
    expect(classroomLinks('OWNER', 'cs52').assignment(form)).toBe(
      `${WEBAPP}/admin/cs52/assignments/a3`
    );
    expect(classroomLinks('TEACHER', 'cs52').assignment(form)).toBe(
      `${WEBAPP}/teacher/cs52/assignments/a3`
    );
    expect(classroomLinks('ASSISTANT', 'cs52').assignment(form)).toBeNull();
    // A student's assignments/:id serves repository work only.
    expect(classroomLinks('STUDENT', 'cs52').assignment(form)).toBe(
      `${WEBAPP}/student/cs52/assignments?assignment=a3`
    );
  });

  it("gives a module's own page to the owner only, the list to everyone else", () => {
    expect(classroomLinks('OWNER', 'cs52').module('week-1')).toBe(
      `${WEBAPP}/admin/cs52/modules/week-1`
    );
    expect(classroomLinks('OWNER', 'cs52').module(null)).toBe(`${WEBAPP}/admin/cs52/modules`);
    for (const [role, prefix] of [
      ['TEACHER', 'teacher'],
      ['ASSISTANT', 'assistant'],
      ['STUDENT', 'student'],
    ] as const) {
      expect(classroomLinks(role, 'cs52').module('week-1')).toBe(
        `${WEBAPP}/${prefix}/cs52/modules`
      );
    }
  });

  it("gives a repository's own page to an owner or assistant, the list to a teacher or student", () => {
    expect(classroomLinks('OWNER', 'cs52').repository('Lab 1')).toBe(
      `${WEBAPP}/admin/cs52/repos/Lab%201`
    );
    expect(classroomLinks('ASSISTANT', 'cs52').repository('Lab 1')).toBe(
      `${WEBAPP}/assistant/cs52/repos/Lab%201`
    );
    expect(classroomLinks('TEACHER', 'cs52').repository('Lab 1')).toBe(
      `${WEBAPP}/teacher/cs52/repos`
    );
    expect(classroomLinks('STUDENT', 'cs52').repository('Lab 1')).toBe(
      `${WEBAPP}/student/cs52/repos`
    );
  });

  it('encodes what goes in a path segment', () => {
    expect(classroomLinks('OWNER', 'cs52').repository('a/../b?c#d')).toBe(
      `${WEBAPP}/admin/cs52/repos/a%2F..%2Fb%3Fc%23d`
    );
    expect(classroomLinks('OWNER', 'cs52').page('../x')).toBe(`${WEBAPP}/admin/cs52/pages/..%2Fx`);
  });
});

describe('forms', () => {
  it('links the fill page, the builder and the responses in the pages app', () => {
    expect(formUrl('cs52', 'waitlist')).toBe('http://localhost:7100/cs52/forms/waitlist');
    expect(formStaffUrls('cs52', 'waitlist')).toEqual({
      edit_url: 'http://localhost:7100/cs52/forms/waitlist/edit',
      responses_url: 'http://localhost:7100/cs52/forms/waitlist/responses',
    });
  });

  it('reads PAGES_URL at call time, trailing slash dropped', () => {
    vi.stubEnv('PAGES_URL', 'https://pages.example.test/');
    expect(formUrl('cs52', 'waitlist')).toBe('https://pages.example.test/cs52/forms/waitlist');
  });

  it('gives no link in production without PAGES_URL, never a localhost one', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PAGES_URL', '');
    expect(formUrl('cs52', 'waitlist')).toBeNull();
    expect(formStaffUrls('cs52', 'waitlist')).toEqual({
      edit_url: null,
      responses_url: null,
    });
  });
});

describe('deck links', () => {
  const deck = { id: 'd1', kind: 'DECK', is_draft: false };
  const base = 'http://localhost:6500/d1';

  it('gives a student the view, and the speaker view only when the deck shares its notes', () => {
    expect(deckUrls(deck, { isStaff: false, canEdit: false })).toEqual({
      url: base,
    });
    expect(
      deckUrls({ ...deck, show_speaker_notes: true }, { isStaff: false, canEdit: false })
    ).toEqual({ url: base, speaker_notes_url: `${base}/speaker` });
  });

  it('gives staff the presenter and notes, and editors the editor', () => {
    expect(deckUrls(deck, { isStaff: true, canEdit: false })).toEqual({
      url: base,
      present_url: `${base}/present`,
      speaker_notes_url: `${base}/speaker`,
    });
    expect(deckUrls(deck, { isStaff: true, canEdit: true })).toEqual({
      url: base,
      editor_url: `${base}?mode=edit`,
      present_url: `${base}/present`,
      speaker_notes_url: `${base}/speaker`,
    });
  });

  it('keeps presenting a draft to its editors', () => {
    const draft = { ...deck, is_draft: true };
    expect(deckUrls(draft, { isStaff: true, canEdit: false })).not.toHaveProperty('present_url');
    expect(deckUrls(draft, { isStaff: true, canEdit: true })).toHaveProperty(
      'present_url',
      `${base}/present`
    );
  });

  it('gives a file or link slide its address only', () => {
    for (const kind of ['FILE', 'LINK']) {
      expect(deckUrls({ ...deck, kind }, { isStaff: true, canEdit: true })).toEqual({ url: base });
    }
  });

  it('gives no link in production without SLIDES_URL', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SLIDES_URL', '');
    expect(deckUrls(deck, { isStaff: true, canEdit: true })).toEqual({
      url: null,
      editor_url: null,
      present_url: null,
      speaker_notes_url: null,
    });
  });

  it('decides editing as the slides gate does', () => {
    const own = { created_by: 'u1', allow_team_edit: false };
    expect(canEditDeck(['OWNER'], 'u2', own)).toBe(true);
    expect(canEditDeck(['TEACHER'], 'u2', own)).toBe(true);
    expect(canEditDeck(['ASSISTANT'], 'u1', own)).toBe(true);
    expect(canEditDeck(['ASSISTANT'], 'u2', own)).toBe(false);
    expect(canEditDeck(['ASSISTANT'], 'u2', { ...own, allow_team_edit: true })).toBe(true);
    expect(canEditDeck(['STUDENT'], 'u1', own)).toBe(false);
  });

  it("reads the caller's roles: a student who also assists still gets no staff links", () => {
    const slide = { ...deck, created_by: 'u1', allow_team_edit: false };
    expect(deckUrlsFor({ role: 'STUDENT', roles: ['STUDENT'] }, 'u1', slide)).toEqual({
      url: base,
    });
    expect(
      deckUrlsFor({ role: 'ASSISTANT', roles: ['ASSISTANT', 'STUDENT'] }, 'u2', slide)
    ).toEqual({
      url: base,
      present_url: `${base}/present`,
      speaker_notes_url: `${base}/speaker`,
    });
  });
});

describe('slidePositions', () => {
  const slide = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    html: '<p/>',
    ...over,
  });

  it('numbers a plain deck in order', () => {
    const at = slidePositions([slide('a'), slide('b')]);
    expect(at.get('b')).toEqual({ h: 1, v: 0 });
    expect(revealHash({ h: 1, v: 0 })).toBe('#/1');
    expect(revealHash({ h: 2, v: 1 })).toBe('#/2/1');
  });

  it('leaves out a data-hidden slide and a data-visibility hidden one', () => {
    const at = slidePositions([
      slide('a', { hidden: true }),
      slide('b', { attrs: { 'data-visibility': 'hidden' } }),
      slide('c'),
    ]);
    expect(at.get('a')).toBeNull();
    expect(at.get('b')).toBeNull();
    expect(at.get('c')).toEqual({ h: 0, v: 0 });
  });

  it('numbers a stack’s children, skipping a hidden one', () => {
    const at = slidePositions([
      slide('top'),
      {
        id: 'stack',
        children: [slide('c1'), slide('c2', { hidden: true }), slide('c3')],
      },
    ]);
    expect(at.get('stack')).toEqual({ h: 1, v: 0 });
    expect(at.get('c2')).toBeNull();
    expect(at.get('c3')).toEqual({ h: 1, v: 1 });
  });

  it('drops a hidden stack whole, and an emptied stack unless it has content of its own', () => {
    const at = slidePositions([
      { id: 'gone', hidden: true, children: [slide('g1')] },
      { id: 'empty', children: [slide('e1', { hidden: true })] },
      // reveal.js removes the stack with its last data-visibility hidden child.
      {
        id: 'mixed',
        children: [
          slide('m1', { hidden: true }),
          slide('m2', { attrs: { 'data-visibility': 'hidden' } }),
        ],
      },
      {
        id: 'kept',
        html: '<h1>Title</h1>',
        children: [slide('k1', { attrs: { 'data-visibility': 'hidden' } })],
      },
      slide('last'),
    ]);
    expect(at.get('g1')).toBeNull();
    expect(at.get('empty')).toBeNull();
    expect(at.get('mixed')).toBeNull();
    expect(at.get('kept')).toEqual({ h: 0, v: 0 });
    expect(at.get('last')).toEqual({ h: 1, v: 0 });
  });

  it('keeps an emptied stack whose only content is its notes', () => {
    const at = slidePositions([
      { id: 'noted', notes: '<p>say this</p>', children: [slide('n1', { hidden: true })] },
      slide('last'),
    ]);
    expect(at.get('noted')).toEqual({ h: 0, v: 0 });
    expect(at.get('last')).toEqual({ h: 1, v: 0 });
  });

  it('has editor slide links only in a deck using one hidden-slide syntax', () => {
    const app = slide('a', { hidden: true });
    const reveal = slide('r', { attrs: { 'data-visibility': 'hidden' } });
    expect(editorSlideLinksHold([app, slide('b')])).toBe(true);
    expect(editorSlideLinksHold([reveal, slide('b')])).toBe(true);
    expect(editorSlideLinksHold([reveal, { id: 's', children: [app] }])).toBe(false);
  });
});
