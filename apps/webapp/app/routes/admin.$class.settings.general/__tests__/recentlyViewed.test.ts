/**
 * The "Recently Viewed" switch on General settings: OWNER-gated, and the save
 * writes only `recently_viewed_enabled`, never anything else in the body.
 * Independent of the "Recent Viewers" switch's own `recent_viewers_enabled`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requestImpersonator: vi.fn(),
  assertClassroomAccess: vi.fn(),
  updateSettings: vi.fn(),
}));

vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: (...a: unknown[]) => mocks.requestImpersonator(...a),
}));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.assertClassroomAccess(...a),
  assertClassroomMutationAllowed: vi.fn(),
}));

vi.mock('@classmoji/services', () => ({
  ClassroomSettingsValidationError: class extends Error {},
  ClassmojiService: {
    classroom: { updateSettings: (...a: unknown[]) => mocks.updateSettings(...a) },
  },
}));

vi.mock('~/components', () => ({ SettingSection: () => null }));
vi.mock('~/hooks', () => ({ useGlobalFetcher: () => ({ fetcher: null }) }));

const { action } = await import('../route');

const save = (body: unknown, name = 'saveRecentlyViewed') =>
  action({
    params: { class: 'cs52' },
    request: new Request(`http://x/admin/cs52/settings/general?/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  } as never) as Promise<{ success?: string; error?: string; action?: string }>;

/** The actor the route hands the settings service. */
const ACTOR = {
  userId: 'owner-1',
  role: 'OWNER',
  tool: 'web:settings.general.recently_viewed',
  impersonatedBy: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requestImpersonator.mockResolvedValue(null);
  mocks.assertClassroomAccess.mockResolvedValue({
    userId: 'owner-1',
    classroom: { id: 'c1', status: 'ACTIVE' },
    membership: { role: 'OWNER' },
  });
  mocks.updateSettings.mockResolvedValue({});
});

describe('saveRecentlyViewed', () => {
  it('is gated to OWNER', async () => {
    await save({ recently_viewed_enabled: false });
    expect(mocks.assertClassroomAccess).toHaveBeenCalledWith(
      expect.objectContaining({ allowedRoles: ['OWNER'], classroomSlug: 'cs52' })
    );
  });

  it('writes the switch, on and off', async () => {
    const result = await save({ recently_viewed_enabled: false });
    expect(mocks.updateSettings).toHaveBeenCalledWith(
      'c1',
      { recently_viewed_enabled: false },
      ACTOR
    );
    expect(result).toMatchObject({
      success: 'Recently viewed updated',
      action: 'save-recently-viewed',
    });

    await save({ recently_viewed_enabled: true });
    expect(mocks.updateSettings).toHaveBeenLastCalledWith(
      'c1',
      { recently_viewed_enabled: true },
      ACTOR
    );
  });

  it('ignores every other settings field in the body, including recent_viewers_enabled', async () => {
    await save({
      recently_viewed_enabled: true,
      recent_viewers_enabled: false,
      final_grades_released: true,
      show_grades_to_students: true,
      anthropic_api_key: 'sk-x',
    });
    expect(mocks.updateSettings).toHaveBeenCalledWith(
      'c1',
      { recently_viewed_enabled: true },
      ACTOR
    );
  });

  it('no longer answers to the old saveExtensionSettings name', async () => {
    await expect(
      save({ recently_viewed_enabled: true }, 'saveExtensionSettings')
    ).rejects.toThrow();
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });
});
