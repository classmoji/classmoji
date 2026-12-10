/**
 * The pages resource (and `list_pages`, which mirrors it): an owner's or
 * teacher's rows carry `share_url`, the address the web editor's Copy link
 * gives, built by the one shared rule (`pageShareUrlFor`) from the AUTHORIZED
 * classroom's id, status, archive flag and slug, with PAGES_URL as the fallback
 * origin; null for a draft. Assistant and student rows are unchanged.
 *
 * `pageShareUrlFor` is faked here: what it decides is pinned in
 * packages/services/…/siteLinks.pageShareUrl.test.ts. This file pins the wiring.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../mcp/registry.ts';

const findByClassroomId = vi.fn();
const findForStudentMenu = vi.fn();
const pageShareUrlFor = vi.fn();

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    page: {
      findByClassroomId: (...a: unknown[]) => findByClassroomId(...a),
      findForStudentMenu: (...a: unknown[]) => findForStudentMenu(...a),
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
  findForStudentMenu.mockReset().mockResolvedValue([{ id: 'p-pub', title: 'Week 1' }]);
  // The real builder's shape: null for a draft, an address otherwise.
  pageShareUrlFor
    .mockReset()
    .mockResolvedValue((p: { id: string; is_draft: boolean }) =>
      p.is_draft ? null : `https://share.test/${p.id}`
    );
  vi.stubEnv('PAGES_URL', 'https://pages.test/');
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

  it('builds it from the authorized classroom and PAGES_URL, once per classroom', async () => {
    await pagesResource.handler(VARS, ctxFor('OWNER'), URI);
    expect(pageShareUrlFor).toHaveBeenCalledTimes(1);
    expect(pageShareUrlFor).toHaveBeenCalledWith(
      { id: 'class-1', status: 'ACTIVE', is_archived: false },
      'https://pages.test',
      'cs52-26f'
    );
  });

  it('is null on every row in production without PAGES_URL', async () => {
    vi.stubEnv('PAGES_URL', '');
    vi.stubEnv('NODE_ENV', 'production');
    const result = (await pagesResource.handler(VARS, ctxFor('OWNER'), URI)) as {
      pages: StaffRow[];
    };
    expect(result.pages.every(p => p.share_url === null)).toBe(true);
    expect(pageShareUrlFor).not.toHaveBeenCalled();
  });

  it.each([['ASSISTANT'], ['STUDENT']] as const)(
    'leaves a %s row as it was, with no share_url',
    async role => {
      const result = (await pagesResource.handler(VARS, ctxFor(role), URI)) as {
        pages: Array<Record<string, unknown>>;
      };
      expect(result.pages).toEqual([{ id: 'p-pub', title: 'Week 1', menu_order: null }]);
      expect(pageShareUrlFor).not.toHaveBeenCalled();
    }
  );
});
