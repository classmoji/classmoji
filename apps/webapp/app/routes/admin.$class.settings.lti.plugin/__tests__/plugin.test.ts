/**
 * The Coursera plugin download (`admin.$class.settings.lti.plugin`): the
 * course link screen's OWNER gate and LTI rule (`ltiSetupRefusal`, real
 * here), refused under View as, for a Coursera course link of this classroom
 * only. The zip holds `manifest.json` and `index.html`: a real name, the
 * plugin's sandbox, configuration examples naming this webapp's `/lti/embed`
 * and this course link, no macro, and a frame that takes only that URL.
 */

import JSZip from 'jszip';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireClassroomAdmin: vi.fn(),
  recordRefusal: vi.fn(),
  courseraPluginLink: vi.fn(),
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomAdmin: (...a: unknown[]) => mocks.requireClassroomAdmin(...a),
}));
vi.mock('@classmoji/auth/refusal-audit', () => ({
  recordRefusal: (...a: unknown[]) => mocks.recordRefusal(...a),
}));
vi.mock('@classmoji/services/lti', async () => {
  const real =
    await vi.importActual<typeof import('@classmoji/services/lti')>('@classmoji/services/lti');
  return { ...real, courseraPluginLink: (...a: unknown[]) => mocks.courseraPluginLink(...a) };
});

const { LtiRefusal } = await import('@classmoji/services/lti');
const { loader } = await import('../route');
const { routerArgs } = await import('../../../__tests__/support/routerUrl.ts');

const OWNER = 'owner-1';
const WEBAPP = 'https://app.classmoji.test';
const gate = (over: Record<string, unknown> = {}, classroom: Record<string, unknown> = {}) => ({
  userId: OWNER,
  classroom: {
    id: 'class-x',
    slug: 'x',
    status: 'ACTIVE',
    is_archived: false,
    is_example: false,
    ...classroom,
  },
  membership: { role: 'OWNER', has_accepted_invite: true },
  impersonatedBy: null,
  ...over,
});

const load = (query = '?link=link-x', method = 'GET') =>
  loader({
    params: { class: 'x' },
    ...routerArgs(`${WEBAPP}/admin/x/settings/lti/plugin${query}`, { method }),
  } as never) as Promise<Response>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv('PLATFORM_ADMIN_USER_IDS', OWNER);
  vi.stubEnv('WEBAPP_URL', `${WEBAPP}/`);
  mocks.requireClassroomAdmin.mockResolvedValue(gate());
  mocks.courseraPluginLink.mockResolvedValue({ id: 'link-x' });
});

describe('the Coursera plugin download', () => {
  it('runs the OWNER gate and looks the link up in the gate’s classroom', async () => {
    const res = await load();
    expect(mocks.requireClassroomAdmin).toHaveBeenCalledWith(expect.any(Request), 'x', {
      resourceType: 'LTI_CONNECTION',
      action: 'download_lti_plugin',
    });
    expect(mocks.courseraPluginLink).toHaveBeenCalledWith({
      linkId: 'link-x',
      classroomId: 'class-x',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/zip');
    expect(res.headers.get('Content-Disposition')).toBe(
      'attachment; filename="classmoji-coursera-plugin.zip"'
    );
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
  });

  it('holds a manifest and a page made for this course link', async () => {
    const zip = await JSZip.loadAsync(await (await load()).arrayBuffer());
    expect(Object.keys(zip.files).sort()).toEqual(['index.html', 'manifest.json']);
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
    expect(manifest.name).toBe('Classmoji');
    expect(`${manifest.name} ${manifest.short_name} ${manifest.description}`).not.toMatch(/test/i);
    expect(manifest.maintainer).toEqual({ name: 'Classmoji', email: 'hello@classmoji.io' });
    expect(manifest.sandbox.split(' ').sort()).toEqual(
      [
        'allow-forms',
        'allow-popups',
        'allow-popups-to-escape-sandbox',
        'allow-same-origin',
        'allow-scripts',
        'allow-storage-access-by-user-activation',
      ].sort()
    );
    expect(manifest.macros).toEqual([]);
    expect(JSON.stringify(manifest)).not.toContain('HASHED');
    const urls = manifest.configurationExamples.map(
      (example: { configuration: { url: string } }) => new URL(example.configuration.url)
    );
    expect(urls).toHaveLength(2);
    for (const url of urls) {
      expect(url.origin).toBe(WEBAPP);
      expect(url.pathname).toBe('/lti/embed');
      expect(url.searchParams.get('link')).toBe('link-x');
      expect(url.searchParams.get('item')).toMatch(/^https:\/\/www\.coursera\.org\//);
    }
    expect(urls.map((url: URL) => [...url.searchParams.keys()].sort().join())).toEqual([
      'item,link,page',
      'deck,item,link',
    ]);

    const page = await zip.file('index.html')!.async('string');
    expect(page).toContain(`var ORIGIN = "${WEBAPP}";`);
    expect(page).toContain("url.origin === ORIGIN && url.pathname === '/lti/embed'");
    expect(page).toContain('allow="storage-access"');
    expect(page).not.toMatch(/COURSE_HASHED_USER_ID|hid=/);
  });

  it('is refused under View as, and recorded', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue(gate({ impersonatedBy: 'admin-9' }));
    const res = await load();
    expect(res.status).toBe(403);
    expect(mocks.courseraPluginLink).not.toHaveBeenCalled();
    expect(mocks.recordRefusal).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ userId: OWNER, impersonatedBy: 'admin-9' }),
      { tool: 'web:settings.lti.plugin', reason: 'impersonating' }
    );
  });

  it('answers 404 while LTI is not open to the caller, recording nothing', async () => {
    vi.stubEnv('PLATFORM_ADMIN_USER_IDS', 'someone-else');
    const res = await load();
    expect(res.status).toBe(404);
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
    expect(mocks.courseraPluginLink).not.toHaveBeenCalled();
  });

  it('is refused for an owner whose invite is not accepted, as role', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue(
      gate({ membership: { role: 'OWNER', has_accepted_invite: false } })
    );
    const res = await load();
    expect(res.status).toBe(403);
    expect(await res.text()).toMatch(/Accept your invite/);
    expect(mocks.courseraPluginLink).not.toHaveBeenCalled();
    expect(mocks.recordRefusal).toHaveBeenCalledWith(expect.any(Request), expect.anything(), {
      tool: 'web:settings.lti.plugin',
      reason: 'role',
    });
  });

  it('is refused in a class that is not open, as feature_off', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue(gate({}, { is_archived: true }));
    const res = await load();
    expect(res.status).toBe(403);
    expect(mocks.recordRefusal).toHaveBeenCalledWith(expect.any(Request), expect.anything(), {
      tool: 'web:settings.lti.plugin',
      reason: 'feature_off',
    });
  });

  it('answers another classroom’s link as missing, recorded as other_classroom', async () => {
    mocks.courseraPluginLink.mockRejectedValue(new LtiRefusal('not_found', { foreign: true }));
    const res = await load('?link=link-y');
    expect(res.status).toBe(404);
    expect(mocks.recordRefusal).toHaveBeenCalledWith(expect.any(Request), expect.anything(), {
      tool: 'web:settings.lti.plugin',
      reason: 'other_classroom',
    });
  });

  it('answers a missing or non-Coursera link 404, recording nothing, and no link 400', async () => {
    mocks.courseraPluginLink.mockRejectedValue(new LtiRefusal('not_found'));
    const missing = await load('?link=nope');
    const missingText = await missing.text();
    expect(missing.status).toBe(404);
    mocks.courseraPluginLink.mockRejectedValue(new LtiRefusal('not_found', { foreign: true }));
    expect(await (await load('?link=link-y')).text()).toBe(missingText);
    expect(mocks.recordRefusal).toHaveBeenCalledTimes(1);
    expect((await load('')).status).toBe(400);
  });

  it('records nothing for a HEAD request', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue(gate({ impersonatedBy: 'admin-9' }));
    expect((await load('?link=link-x', 'HEAD')).status).toBe(403);
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
  });
});
