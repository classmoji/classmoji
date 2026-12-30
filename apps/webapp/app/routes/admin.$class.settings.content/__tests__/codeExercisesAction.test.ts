/**
 * The "Code exercises" switch as the route runs it: OWNER only, in a class open
 * to writes, refused where the deployment has no runner, and one write and one
 * audit row per change. `codeExercises.test.ts` has the rules of the write
 * itself; here is what the action hands it.
 */

import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sameObject } from '../../../__tests__/support/sameObject.ts';

const mocks = vi.hoisted(() => ({
  assertClassroomAccess: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  addClassroomAuditLog: vi.fn(),
  classroomUpdate: vi.fn(),
}));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.assertClassroomAccess(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));
vi.mock('~/utils/collab.server', () => ({ collabServerEnv: vi.fn(), notifyCollabFlag: vi.fn() }));
vi.mock('@classmoji/database', () => ({
  default: () => ({ classroom: { update: (...a: unknown[]) => mocks.classroomUpdate(...a) } }),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {},
  ClassroomSettingsEntitlementError: class extends Error {},
}));
vi.mock('@classmoji/utils', () => ({ getContentRepoName: () => 'content-repo' }));

// The action is what is under test; the view layer only needs to import.
vi.mock('~/constants', async () => ({
  ActionTypes: (
    await vi.importActual<typeof import('~/constants/actionTypes')>('~/constants/actionTypes')
  ).ActionTypes,
}));
vi.mock('~/components', () => ({ SettingSection: () => null }));
vi.mock('~/hooks', () => ({ useGlobalFetcher: () => ({ fetcher: { submit: vi.fn() } }) }));
vi.mock('~/hooks/useGitWeb', () => ({ useGitWeb: () => ({}) }));
vi.mock('antd', () => ({
  App: Object.assign(() => null, { useApp: () => ({ modal: { confirm: vi.fn() } }) }),
  Button: () => null,
  Form: Object.assign(() => null, { Item: () => null }),
  Switch: () => null,
}));
vi.mock('@tabler/icons-react', () => ({ IconExternalLink: () => null }));
vi.mock('react-router', () => ({ useParams: () => ({ class: 'cs1-26f' }) }));

const route = await import('../route.tsx');
const { CODE_EXERCISES_COPY, CODE_EXERCISES_TOOL } = await import('../codeExercises.server.ts');

const CLASS_SLUG = 'cs1-26f';
let request: Request;

const gate = (classroom: Record<string, unknown> = {}) =>
  mocks.assertClassroomAccess.mockResolvedValue({
    userId: 'owner-1',
    classroom: {
      id: 'class-1',
      slug: CLASS_SLUG,
      status: 'ACTIVE',
      code_exercises_enabled: false,
      ...classroom,
    },
    membership: { id: 'm-1', role: 'OWNER' },
  });

const toggle = (enabled: unknown) => {
  request = new Request(`http://localhost/admin/${CLASS_SLUG}/settings/content`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ _action: 'saveCodeExercises', enabled }),
  });
  return route.action({
    params: { class: CLASS_SLUG },
    request,
  } as unknown as Parameters<typeof route.action>[0]);
};

const nothingChanged = () => {
  expect(mocks.classroomUpdate).not.toHaveBeenCalled();
  expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
};

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  gate();
  mocks.classroomUpdate.mockResolvedValue({ id: 'class-1' });
  const key = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  vi.stubEnv('WEBAPP_URL', 'https://app.example.test');
  vi.stubEnv('PAGES_URL', 'https://pages.example.test');
  vi.stubEnv('SLIDES_URL', 'https://slides.example.test');
  vi.stubEnv('MOJISHELL_RUNNER_URL', 'https://runner.test');
  vi.stubEnv('MOJISHELL_PREVIEW_URL', 'https://preview.test');
  vi.stubEnv('MOJISHELL_TOKEN_ISSUER', 'example');
  vi.stubEnv('MOJISHELL_TOKEN_KEY', JSON.stringify({ ...key, kid: 'k' }));
  vi.stubEnv('MOJISHELL_TOKEN_OTHER_KEYS', '');
});
afterEach(() => vi.unstubAllEnvs());

describe('the code exercises switch', () => {
  it('asks for an OWNER, and for a class open to writes', async () => {
    await toggle(true);
    expect(mocks.assertClassroomAccess).toHaveBeenCalledWith(
      expect.objectContaining({ classroomSlug: CLASS_SLUG, allowedRoles: ['OWNER'] })
    );
    expect(mocks.assertClassroomMutationAllowed).toHaveBeenCalledWith({
      status: 'ACTIVE',
      role: 'OWNER',
    });
  });

  it('changes nothing when the role is refused', async () => {
    mocks.assertClassroomAccess.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    await expect(toggle(true)).rejects.toMatchObject({ status: 403 });
    nothingChanged();
  });

  it('changes nothing in a locked class', async () => {
    gate({ status: 'LOCKED' });
    mocks.assertClassroomMutationAllowed.mockImplementation(() => {
      throw new Response('Locked', { status: 403 });
    });
    await expect(toggle(true)).rejects.toMatchObject({ status: 403 });
    nothingChanged();
  });

  it.each([
    [true, CODE_EXERCISES_COPY.on],
    [false, CODE_EXERCISES_COPY.off],
  ])('writes the column of this class and one audit row: %s', async (enabled, success) => {
    gate({ code_exercises_enabled: !enabled });
    expect(await toggle(enabled)).toMatchObject({ success });
    expect(mocks.classroomUpdate).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'class-1' },
      data: { code_exercises_enabled: enabled },
      select: { id: true },
    });
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledExactlyOnceWith({
      request: sameObject(request),
      classroomId: 'class-1',
      userId: 'owner-1',
      role: 'OWNER',
      action: 'UPDATE',
      resourceType: 'CONTENT_SETTINGS',
      resourceId: 'class-1',
      metadata: {
        tool: CODE_EXERCISES_TOOL,
        field: 'code_exercises_enabled',
        from: !enabled,
        value: enabled,
      },
    });
  });

  it('is refused where the deployment has no runner', async () => {
    vi.stubEnv('MOJISHELL_RUNNER_URL', '');
    vi.stubEnv('MOJISHELL_PREVIEW_URL', '');
    vi.stubEnv('MOJISHELL_TOKEN_ISSUER', '');
    vi.stubEnv('MOJISHELL_TOKEN_KEY', '');
    vi.stubEnv('MOJISHELL_RUNNER_RECORD', '');
    expect(await toggle(true)).toMatchObject({ error: CODE_EXERCISES_COPY.unavailable });
    nothingChanged();
  });
});
