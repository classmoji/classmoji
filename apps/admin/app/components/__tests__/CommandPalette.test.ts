import { describe, expect, it, vi } from 'vitest';

vi.mock('react-router', () => ({ useNavigate: () => () => {} }));
vi.mock('~/hooks/useViewAs', () => ({ useViewAs: () => ({ viewAs: async () => {} }) }));

const { readSearchResponse } = await import('../CommandPalette');

/**
 * The ⌘K palette reads a search answer as results only when the search
 * answered: any error status, or a body that is not results, reads as
 * unavailable (null), so the palette says so instead of keeping what an
 * earlier search found.
 */
describe('the palette reading a search answer', () => {
  const results = { people: [], classrooms: [{ slug: 'cs1' }], posts: [] };

  it('an OK answer with results is its results', async () => {
    expect(await readSearchResponse(Response.json(results))).toEqual(results);
  });

  it('an error status is unavailable, whatever the body', async () => {
    for (const status of [401, 403, 429, 500, 503]) {
      expect(await readSearchResponse(Response.json(results, { status }))).toBeNull();
    }
  });

  it('an OK answer that is not results is unavailable', async () => {
    expect(await readSearchResponse(new Response('<html>sign in</html>'))).toBeNull();
    expect(await readSearchResponse(Response.json({ people: [] }))).toBeNull();
    expect(await readSearchResponse(Response.json(null))).toBeNull();
  });
});
