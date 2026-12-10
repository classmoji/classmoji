import type { RoleCeiling } from './roleCeiling.ts';
import { ClassmojiService, prisma } from './db.server.ts';
import { lexiconSidebarRow, type LexiconSidebarRow } from './lexiconSidebar.ts';

/**
 * The sidebar's "Lexicon" row for this user in this classroom
 * (`lexiconSidebarRow`), read with the lexicon rule and one count. A failed
 * read leaves the row out; the page list still loads.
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
    if (!viewer.canRead) return null;
    const termCount = await prisma.lexiconTerm.count({ where: { classroom_id: classroomId } });
    return lexiconSidebarRow({ viewer, termCount });
  } catch (error) {
    console.warn('[pages] lexicon sidebar row unavailable:', error);
    return null;
  }
}
