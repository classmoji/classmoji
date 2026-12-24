/**
 * The Coursera plugin's download is fetched: the zip on success, the plugin
 * route's own sentence on a refusal, a fixed sentence otherwise. A refusal
 * reaches the owner as text, never as a failed download.
 */
import { describe, expect, it, vi } from 'vitest';
import { fetchPlugin } from '../pluginDownload';

const answer = (status: number, body: string, type: string) =>
  vi.fn(async () => new Response(body, { status, headers: { 'Content-Type': type } }));

describe('fetchPlugin', () => {
  it('hands back the zip', async () => {
    const fetcher = answer(200, 'PK', 'application/zip');
    const got = await fetchPlugin('/admin/c/settings/lti/plugin?link=l', fetcher as never);
    expect('zip' in got && (await got.zip.text())).toBe('PK');
    expect(fetcher).toHaveBeenCalledWith('/admin/c/settings/lti/plugin?link=l', {
      credentials: 'same-origin',
    });
  });

  it("hands back the route's sentence for a refusal", async () => {
    const sentence =
      'LTI is available in a class that is active, not archived and not an example class.';
    expect(
      await fetchPlugin('/p', answer(403, sentence, 'text/plain; charset=utf-8') as never)
    ).toEqual({ error: sentence });
  });

  it('a page that is not the sentence, or a failed fetch, gets the fixed sentence', async () => {
    const fixed = { error: "The Coursera plugin couldn't be downloaded. Try again." };
    expect(await fetchPlugin('/p', answer(500, '<html>', 'text/html') as never)).toEqual(fixed);
    const down = vi.fn(async () => {
      throw new TypeError('offline');
    });
    expect(await fetchPlugin('/p', down as never)).toEqual(fixed);
  });
});
