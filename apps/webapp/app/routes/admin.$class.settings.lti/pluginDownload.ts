/**
 * The Coursera plugin's download, fetched rather than followed, so a
 * refusal's sentence (the plugin route answers each refusal as plain text)
 * reaches the owner instead of a failed download.
 */

export const PLUGIN_FILE_NAME = 'classmoji-coursera-plugin.zip';
const FAILED = "The Coursera plugin couldn't be downloaded. Try again.";

/** The zip, or the sentence to show. */
export async function fetchPlugin(
  href: string,
  fetcher: typeof fetch = fetch
): Promise<{ zip: Blob } | { error: string }> {
  try {
    const response = await fetcher(href, { credentials: 'same-origin' });
    if (response.ok) return { zip: await response.blob() };
    const text = response.headers.get('content-type')?.startsWith('text/plain')
      ? (await response.text()).trim().slice(0, 300)
      : '';
    return { error: text || FAILED };
  } catch {
    return { error: FAILED };
  }
}

/** Saves `zip` through a temporary link, as the browser's download. */
export function saveZip(zip: Blob) {
  const url = URL.createObjectURL(zip);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = PLUGIN_FILE_NAME;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}
