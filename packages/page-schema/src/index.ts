/**
 * @classmoji/page-schema — the page block schema, shared by the pages editor,
 * the collab server and the git worker. Browser- and server-safe: no React
 * renderers of its own, no DOM at import time, no app aliases (it runs under
 * `node --experimental-strip-types`). The Y.Doc helpers (a plain BlockNote
 * editor, no DOM) are in `@classmoji/page-schema/server`. HTML parsing and
 * rendering, which pull in @blocknote/server-util and jsdom, are in a package
 * of their own, `@classmoji/page-html`, so this one installs neither.
 */
export {
  SCHEMA_VERSION,
  FRAGMENT,
  META_MAP,
  COVER_IMAGE_KEY,
  NAV_GRID_EMPTY_ENTRIES,
  TERM_STYLE_TYPE,
} from './constants.ts';
export {
  termStyleConfig,
  withTermMark,
  renderTermSpan,
  createTermStyleSpec,
  pageStyleSpecs,
} from './term.ts';
export {
  calloutConfig,
  terminalConfig,
  profileConfig,
  dividerConfig,
  embedConfig,
  videoConfig,
  pageLinkConfig,
  navGridConfig,
  lockedSectionConfig,
  imageConfig,
  imageMeta,
  customBlockConfigs,
  type CustomBlockType,
} from './configs.ts';
export {
  REPLACED_DEFAULT_BLOCKS,
  pageDefaultBlockSpecs,
  createPageCodeBlockSpec,
  createPageHeadingBlockSpec,
  createPageCheckListItemBlockSpec,
  BLOCKNOTE_SHIKI_HIGHLIGHTER,
  codeBlockDisplayLanguage,
  codeBlockHighlightLanguage,
  createPageSchema,
  STEP_SET_META,
  type PageHeadingOptions,
  type PageSchema,
  type ToggledState,
} from './schema.ts';
export { normalizeCodeBlockContent } from './codeContent.ts';
export { cleanPageBlocks, CODE_EXCLUDED_STYLES, type PageContentChange } from './cleanContent.ts';
export {
  lockedSectionGuard,
  lockedSectionGuardPlugin,
  movesBlockOutOfLock,
} from './lockedSectionGuard.ts';
export {
  COPY_BUTTON_CLASS,
  COPY_TOGGLE_CLASS,
  COPY_BUTTON_ICONS,
  COPY_TOGGLE_ICONS,
  COPY_LABEL,
  COPY_TOGGLE_LABEL,
  copyToggleTitle,
  guardControlEvents,
  isCopyable,
  flashCopied,
  writeClipboardText,
} from './copyControl.ts';
export {
  COLLAPSED_LINES,
  COLLAPSE_ABOVE_LINES,
  COLLAPSE_ATTR,
  CODE_EXPAND_CLASS,
  CODE_FADE_CLASS,
  COLLAPSE_TOGGLE_CLASS,
  COLLAPSE_TOGGLE_LABEL,
  SHOW_LESS_LABEL,
  codeBlockText,
  codeExpandBarHTML,
  codeLineCount,
  codePreId,
  collapsesAt,
  isCollapsible,
  showAllLabel,
} from './codeCollapse.ts';
export {
  serializePageContent,
  parsePageContent,
  type PageBlock,
  type PageContent,
  type PageCoverImage,
  type PageCoverStyle,
} from './content.ts';
