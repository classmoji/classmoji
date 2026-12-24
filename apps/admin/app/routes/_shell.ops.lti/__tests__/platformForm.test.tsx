import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

/**
 * The platform form: a frozen platform's kind and multi-tenant setting are
 * shown as fixed, and sent as they are, so an edit of its other fields never
 * reads as a change of either.
 */

vi.mock('react-router', () => ({
  Link: ({ children, to }: { children: unknown; to: string }) => (
    <a href={to}>{children as never}</a>
  ),
  useFetcher: () => ({
    state: 'idle',
    data: undefined,
    Form: ({ children }: { children: unknown }) => <form>{children as never}</form>,
  }),
  useLoaderData: () => ({ rows: [] }),
}));
vi.mock('../../_shell.ops.lti._index/route.server', () => ({
  loadLtiPlatforms: vi.fn(),
  ltiPlatformsAction: vi.fn(),
}));

const { PlatformForm } = await import('../../_shell.ops.lti._index/route');

const ROW = {
  id: 'plat-1',
  name: 'Test LMS',
  issuer: 'https://lms.example.edu',
  authUrl: 'https://lms.example.edu/auth',
  keysUrl: 'https://lms.example.edu/jwks',
  tokenUrl: 'https://lms.example.edu/token',
  apiOrigin: 'https://lms.example.edu',
  multiTenant: true,
  kind: 'canvas' as const,
  disabled: false,
  installs: 1,
  courseLinks: 0,
  frozen: false,
  updatedAt: 5,
};

describe('the platform form', () => {
  it('lets an unfrozen platform change its kind and multi-tenant setting', () => {
    const html = renderToString(<PlatformForm row={ROW} />);
    expect(html).toContain('<select name="kind"');
    expect(html).toMatch(/<input type="checkbox" name="multi_tenant"/);
    expect(html).not.toContain('Fixed: an install has been proven');
    expect(html).toContain('<input type="hidden" name="updatedAt" value="5"/>');
  });

  it('shows a frozen platform’s kind and multi-tenant setting as fixed, sent as they are', () => {
    const html = renderToString(<PlatformForm row={{ ...ROW, frozen: true }} />);
    expect(html).not.toContain('<select name="kind"');
    expect(html).not.toContain('type="checkbox"');
    expect(html).toContain('<input type="hidden" name="kind" value="canvas"/>');
    expect(html).toContain('<input type="hidden" name="multi_tenant" value="true"/>');
    expect(html).toContain('Fixed: an install has been proven');
  });

  it('offers both on a new platform, and Canvas and Coursera as its kinds', () => {
    const html = renderToString(<PlatformForm />);
    expect(html).toContain('<select name="kind"');
    expect(html.match(/<option value="\w+"/g)).toEqual([
      '<option value="canvas"',
      '<option value="coursera"',
    ]);
    expect(html).toMatch(/<input type="checkbox" name="multi_tenant"/);
  });
});
