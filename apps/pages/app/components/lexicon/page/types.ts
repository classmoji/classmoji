/** What the Lexicon page's loader ships (`routes/$classroomSlug.lexicon/lexiconPage.server.ts`). */

/** One term as the page shows it (`LexiconTermView` without its timestamp). */
export interface LexiconPageTerm {
  id: string;
  term: string;
  aliases: string[];
  definition: string;
  example: string | null;
  module: { id: string; title: string } | null;
  related: { id: string; term: string }[];
  /** This viewer's "Know it", or null when they may not keep one. */
  known: boolean | null;
  /** Pages marking the term that this viewer may open. */
  pages: { id: string; title: string }[];
}

export interface LexiconPageModule {
  id: string;
  title: string;
}

export interface LexiconPageAccess {
  /** The accepted teaching team: page counts, "Not on any page yet", the term controls. */
  staff: boolean;
  /** The term controls work: New term, Edit, Delete. */
  canDefine: boolean;
  /** The terms carry this viewer's "Know it" state. */
  showKnown: boolean;
  /** The "Know it" ticks work. */
  canKnow: boolean;
  /** A platform admin is viewing as this user: everything is drawn, nothing works. */
  viewingAs: boolean;
}

export interface LexiconPageData {
  classroom: { id: string; slug: string; name: string };
  terms: LexiconPageTerm[];
  /** The modules the terms name, in the class's order: the module filter. */
  modules: LexiconPageModule[];
  /** Every module of the class, drafts included, for the term form (empty unless `canDefine`). */
  formModules: LexiconPageModule[];
  access: LexiconPageAccess;
}
