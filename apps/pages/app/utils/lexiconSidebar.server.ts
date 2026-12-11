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
}: {
  userId: string;
  classroomId: string;
  roleCeiling: RoleCeiling | null;
}): Promise<LexiconSidebarRow | null> {
  try {
    const viewer = await ClassmojiService.lexicon.lexiconViewer({
      userId,
      classroomId,
      roleCeiling,
    });
    const termCount = await ClassmojiService.lexicon.countTerms({ classroomId });
    return lexiconSidebarRow({ viewer, termCount });
  } catch (error) {
    console.warn('[pages] lexicon sidebar row unavailable:', error);
    return null;
  }
}
