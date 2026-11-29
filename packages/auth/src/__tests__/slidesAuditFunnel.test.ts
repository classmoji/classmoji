/**
 * The slides app's audit funnel after the REAL slide gate, on the same
 * `Request`: under "View as" (an impersonated better-auth session) the row the
 * deck editor writes through `recordAudit` (`apps/slides/app/utils/audit.server.ts`)
 * carries `impersonated_by`, the viewing admin, beside the role the gate
 * resolved; the user's own session writes the row without it. The gate leaves
 * the session's answer for the request (`rememberSessionImpersonator`), so the
 * funnel reads no second session.
 *
 * better-auth and the services are mocked as in slideAccess.test.ts; the
 * audit service's `record` rule runs over a fake `create`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  findByClassroomAndUser: vi.fn(),
  auditCreate: vi.fn(),
  recordNonMemberRefusal: vi.fn(),
  getGitHubTokenForUser: vi.fn(),
}));

vi.mock('better-auth', () => ({
  betterAuth: () => ({ api: { getSession: (...a: unknown[]) => mocks.getSession(...a) } }),
}));
vi.mock('better-auth/adapters/prisma', () => ({ prismaAdapter: () => ({}) }));
vi.mock('better-auth/plugins', () => ({
  admin: () => ({}),
  emailOTP: () => ({}),
  jwt: () => ({}),
}));
vi.mock('@better-auth/mcp', () => ({ mcp: () => ({}) }));
vi.mock('@better-auth/cimd', () => ({ cimd: () => ({}) }));
vi.mock('@better-auth/cimd/node', () => ({ fetchClientMetadataResource: () => null }));
vi.mock('@better-auth/oauth-provider', () => ({
  oauthProviderAuthServerMetadata: () => () => new Response(),
  oauthProviderOpenIdConfigMetadata: () => () => new Response(),
}));
vi.mock('@classmoji/database', () => ({ default: () => ({}) }));

// `@classmoji/auth/server` imports these services from their own subpaths:
// each is the same member of the ClassmojiService fake below.
const { fromServicesFake } = await vi.hoisted(() => import('./support/servicesFake.ts'));
vi.mock('@classmoji/services/audit', () => fromServicesFake('audit'));
vi.mock('@classmoji/services/auth-email', () => fromServicesFake('authEmail'));
vi.mock('@classmoji/services/classroom', () => fromServicesFake('classroom'));
vi.mock('@classmoji/services/classroom-membership', () => fromServicesFake('classroomMembership'));
vi.mock('@classmoji/services/github-user-token', () => fromServicesFake('githubUserToken'));
vi.mock('@classmoji/services/subscription', () => fromServicesFake('subscription'));
vi.mock('@classmoji/services/gitlab-instance', () => fromServicesFake('gitlabInstance'));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    classroomMembership: {
      findByClassroomAndUser: (...a: unknown[]) => mocks.findByClassroomAndUser(...a),
    },
    audit: {
      create: (...a: unknown[]) => mocks.auditCreate(...a),
      record: (row: unknown) =>
        import('./support/auditRecord.ts').then(m =>
          m.recordThrough(r => mocks.auditCreate(r))(row)
        ),
      recordNonMemberRefusal: (...a: unknown[]) => mocks.recordNonMemberRefusal(...a),
    },
    githubUserToken: {
      getGitHubTokenForUser: (...a: unknown[]) => mocks.getGitHubTokenForUser(...a),
    },
  },
}));

const { assertSlideAccess } = await import('../server.ts');
const { recordAudit } = await import('../../../../apps/slides/app/utils/audit.server.ts');

const DECK = {
  id: 'slide-1',
  classroom_id: 'class-1',
  created_by: 'teacher-1',
  allow_team_edit: false,
  is_draft: false,
  is_public: false,
  multiplex_id: null,
  show_speaker_notes: false,
};

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.getGitHubTokenForUser.mockResolvedValue(null);
  mocks.auditCreate.mockResolvedValue({ id: 'row-1' });
  mocks.findByClassroomAndUser.mockResolvedValue({ id: 'm-1', role: 'TEACHER' });
});

/** The gate on `request`, then the deck editor's row through the slides funnel. */
async function editThenRecord(request: Request) {
  const gate = await assertSlideAccess({
    request,
    slideId: DECK.id,
    slide: DECK,
    accessType: 'edit',
  });
  if (!gate.membership) throw new Error('the gate resolved no role');
  await recordAudit(request, {
    user_id: gate.userId as string,
    classroom_id: DECK.classroom_id,
    role: gate.membership.role,
    resource_type: 'SLIDES',
    resource_id: DECK.id,
    action: 'UPDATE',
    data: { tool: 'slides:deck.save', fields: ['content'] },
  });
  return mocks.auditCreate.mock.calls.map(call => call[0]);
}

describe('the slide gate, then the slides funnel, on one request', () => {
  it('under View as: the viewing admin and the gate’s role', async () => {
    mocks.getSession.mockResolvedValue({
      user: { id: 'teacher-1', name: 'Ada' },
      session: { impersonatedBy: 'admin-1' },
    });

    const rows = await editThenRecord(new Request('http://slides/slide-1', { method: 'POST' }));

    expect(rows).toEqual([
      {
        user_id: 'teacher-1',
        classroom_id: 'class-1',
        role: 'TEACHER',
        resource_type: 'SLIDES',
        resource_id: 'slide-1',
        action: 'UPDATE',
        data: { tool: 'slides:deck.save', fields: ['content'], impersonated_by: 'admin-1' },
      },
    ]);
    // The gate's own read of the session is the only one.
    expect(mocks.getSession).toHaveBeenCalledTimes(1);
  });

  it("the user's own session: the same row without impersonated_by", async () => {
    mocks.getSession.mockResolvedValue({ user: { id: 'teacher-1', name: 'Ada' }, session: {} });

    const rows = await editThenRecord(new Request('http://slides/slide-1', { method: 'POST' }));

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ role: 'TEACHER', data: { tool: 'slides:deck.save' } });
    expect(rows[0].data).not.toHaveProperty('impersonated_by');
  });
});
