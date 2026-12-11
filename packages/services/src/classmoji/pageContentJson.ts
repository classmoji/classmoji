/**
 * Reading a stored page `content.json` into its blocks. No imports, so any
 * service may use it without pulling in the page content service.
 */

/**
 * Strict content.json parse: the `{ blocks, coverImage? }` wrapper or the
 * legacy bare block array; anything else (bad JSON, another shape) is null.
 */
export function parseBlocksStrict<Block = unknown>(content: string): Block[] | null {
  try {
    const parsed: unknown = JSON.parse(content);
    if (Array.isArray(parsed)) return parsed as Block[];
    if (
      parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as { blocks?: unknown }).blocks)
    ) {
      return (parsed as { blocks: Block[] }).blocks;
    }
  } catch {
    // Malformed: the caller decides what null means.
  }
  return null;
}
