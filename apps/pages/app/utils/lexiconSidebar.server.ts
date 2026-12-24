import type { RoleCeiling } from './roleCeiling.ts';
import { ClassmojiService } from './db.server.ts';
import { lexiconSidebarRow, type LexiconSidebarRow } from './lexiconSidebar.ts';

/**
 * The sidebar's "Lexicon" row for this user in this classroom
 * (`lexiconSidebarRow`), read with the lexicon rule and the service's term
 * count (the row shows it). A failed read leaves the row out; the page list
 * still loads.
 */
export async function loadLexiconSidebarRow({
  userId,
  classroomId,
  roleCeiling,
  confined,
}: {
  userId: string;
  classroomId: string;
  roleCeiling: RoleCeiling | null;
  /** An LMS learner's confined launch session, else null. */
  confined: { classroomId: string } | null;
}): Promise<LexiconSidebarRow | null> {
  try {
    const viewer = await ClassmojiService.lexicon.lexiconViewer({
      userId,
      classroomId,
      roleCeiling,
      confined,
    });
    const termCount = await ClassmojiService.lexicon.countTerms({ classroomId });
    return lexiconSidebarRow({ viewer, termCount });
  } catch (error) {
    console.warn('[pages] lexicon sidebar row unavailable:', error);
    return null;
  }
}
