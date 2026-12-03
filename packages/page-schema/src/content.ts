import { normalizeCodeBlockContent } from './codeContent.ts';

/**
 * The `content.json` wrapper, serialized exactly as `savePageContent`
 * (packages/services/src/classmoji/pageContent.service.ts) writes it:
 * `{ blocks, coverImage? }`, two-space indent, no trailing newline, and no
 * `coverImage` key at all when there is no cover.
 */

/** A page block as stored in `content.json` (BlockNote JSON). */
export interface PageBlock {
  id?: string;
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: PageBlock[];
}

/**
 * How a cover is displayed. Absent on `PageCoverImage` reads as `'background'`
 * — full-bleed, drawn behind the editor window's chrome, the default since a
 * page opened embedded in the classroom layout. `'inset'` is the traditional
 * boxed cover rendered inline (the only style outside that embed, and still
 * available there as an instructor's choice).
 */
export type PageCoverStyle = 'background' | 'inset';

export interface PageCoverImage {
  url: string;
  position: number;
  style?: PageCoverStyle;
}

export interface PageContent<Block = unknown> {
  blocks: Block[];
  coverImage?: PageCoverImage | null;
}

export function serializePageContent(content: PageContent): string {
  const wrapper: { blocks: unknown; coverImage?: PageCoverImage } = { blocks: content.blocks };
  if (content.coverImage != null) wrapper.coverImage = content.coverImage;
  return JSON.stringify(wrapper, null, 2);
}

/**
 * Parse a stored `content.json`: the `{ blocks, coverImage? }` wrapper, or the
 * older bare block array (read the same way `loadPageContent` does). Code
 * blocks come back as plain text (`normalizeCodeBlockContent`), the only form
 * BlockNote 0.55 loads.
 */
export function parsePageContent(text: string): PageContent {
  const parsed = JSON.parse(text) as unknown;
  if (Array.isArray(parsed)) return { blocks: normalizeCodeBlockContent(parsed), coverImage: null };
  if (parsed && typeof parsed === 'object' && Array.isArray((parsed as PageContent).blocks)) {
    const { blocks, coverImage } = parsed as PageContent;
    return { blocks: normalizeCodeBlockContent(blocks), coverImage: coverImage || null };
  }
  throw new Error('content.json is neither a block array nor a { blocks } wrapper');
}
