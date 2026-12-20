/**
 * The pages resource (and `list_pages`, which mirrors it): an owner's or
 * teacher's rows carry `share_url`, the address the web editor's Copy link
 * gives, built by the one shared rule (`pageShareUrlFor`) from the AUTHORIZED
 * classroom's id, status, archive flag and slug, and each row's slug, draft
 * and public flags; null for a draft. Assistant and student rows are the
 * classroom's published pages, id and title only.
 *
 * `pageShareUrlFor` is faked here: what it decides is pinned in
 * packages/services/…/siteLinks.pageShareUrl.test.ts. This file pins the wiring.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../mcp/registry.ts';

const findByClassroomId = vi.fn();
const findPublishedForClassroom = vi.fn();
const pageShareUrlFor = vi.fn();

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    page: {
      findByClassroomId: (...a: unknown[]) => findByClassroomId(...a),
      findPublishedForClassroom: (...a: unknown[]) => findPublishedForClassroom(...a),
    },
  },
  pageShareUrlFor: (...a: unknown[]) => pageShareUrlFor(...a),
}));

const { pagesResource } = await import('../content.ts');

const VARS = { org: 'org', slug: 'uri-slug' };
const URI = new URL('classmoji://org/uri-slug/pages');

function ctxFor(role: 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT'): ToolContext {
  return {
    viewer: { userId: 'u-1', clientId: 'c', scopes: new Set(['read']) },
    classroom: {
      classroomId: 'class-1',
      role,
      status: 'ACTIVE',
      membership: { id: 'm-1', role },
      classroom: { slug: 'cs52-26f', is_archived: false, settings: {} },
    },
  } as unknown as ToolContext;
}

const PAGES = [
  {
    id: 'p-pub',
    title: 'Week 1',
    slug: 'week-1',
    is_draft: false,
    is_public: true,
  },
  {
    id: 'p-priv',
    title: 'Notes',
    slug: null,
    is_draft: false,
    is_public: false,
  },
  {
    id: 'p-draft',
    title: 'Draft',
    slug: 'draft',
    is_draft: true,
    is_public: false,
  },
];

beforeEach(() => {
  findByClassroomId.mockReset().mockResolvedValue(PAGES);
  findPublishedForClassroom.mockReset().mockResolvedValue([{ id: 'p-pub', title: 'Week 1' }]);
  // The real builder's shape: null for a draft, an address otherwise.
  pageShareUrlFor
    .mockReset()
    .mockResolvedValue((p: { id: string; is_draft: boolean }) =>
      p.is_draft ? null : `https://share.test/${p.id}`
    );
});

afterEach(() => {
  vi.unstubAllEnvs();
});

type StaffRow = { id: string; share_url: string | null };

describe('pages resource share_url', () => {
  it.each([['OWNER'], ['TEACHER']] as const)(
    "gives a %s each page's share_url, null for a draft",
    async role => {
      const result = (await pagesResource.handler(VARS, ctxFor(role), URI)) as {
        pages: StaffRow[];
      };
      expect(result.pages.map(p => [p.id, p.share_url])).toEqual([
        ['p-pub', 'https://share.test/p-pub'],
        ['p-priv', 'https://share.test/p-priv'],
        ['p-draft', null],
      ]);
    }
  );

  it('builds it from the authorized classroom, once per classroom, from each row', async () => {
    const build = vi.fn(() => 'https://share.test/x');
    pageShareUrlFor.mockResolvedValue(build);
    await pagesResource.handler(VARS, ctxFor('OWNER'), URI);
    expect(pageShareUrlFor).toHaveBeenCalledTimes(1);
    expect(pageShareUrlFor).toHaveBeenCalledWith(
      { id: 'class-1', status: 'ACTIVE', is_archived: false },
      'cs52-26f'
    );
    expect(build).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p-priv', is_draft: false, is_public: false })
    );
    expect(build).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p-pub', is_draft: false, is_public: true })
    );
  });

  it('gives staff rows no student-menu fields', async () => {
    findByClassroomId.mockResolvedValue(
      PAGES.map(p => ({ ...p, show_in_student_menu: true, menu_order: 1 }))
    );
    const result = (await pagesResource.handler(VARS, ctxFor('OWNER'), URI)) as {
      pages: Array<Record<string, unknown>>;
    };
    for (const row of result.pages) {
      expect(row).not.toHaveProperty('show_in_student_menu');
      expect(row).not.toHaveProperty('menu_order');
    }
  });

  it.each([['ASSISTANT'], ['STUDENT']] as const)(
    "gives a %s the authorized classroom's published pages, id and title, no share_url",
    async role => {
      findPublishedForClassroom.mockResolvedValue([
        { id: 'p-pub', title: 'Week 1', show_in_student_menu: false, menu_order: 2 },
      ]);
      const result = (await pagesResource.handler(VARS, ctxFor(role), URI)) as {
        pages: Array<Record<string, unknown>>;
      };
      expect(findPublishedForClassroom).toHaveBeenCalledExactlyOnceWith('class-1');
      const prefix = role === 'ASSISTANT' ? 'assistant' : 'student';
      expect(result).toEqual({
        enabled: true,
        pages: [
          {
            id: 'p-pub',
            title: 'Week 1',
            url: `http://localhost:3000/${prefix}/cs52-26f/pages/p-pub`,
          },
        ],
      });
      expect(pageShareUrlFor).not.toHaveBeenCalled();
    }
  );

  it('gives a student nothing when the class hides pages', async () => {
    const ctx = ctxFor('STUDENT');
    (ctx.classroom as unknown as { classroom: { settings: unknown } }).classroom.settings = {
      show_pages: false,
    };
    const result = await pagesResource.handler(VARS, ctx, URI);
    expect(result).toEqual({ enabled: false, pages: [] });
    expect(findPublishedForClassroom).not.toHaveBeenCalled();
  });
});
