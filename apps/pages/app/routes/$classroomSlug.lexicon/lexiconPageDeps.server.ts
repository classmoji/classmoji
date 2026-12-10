import { recordMemberOrNonMemberRefusal } from '@classmoji/auth/refusal-audit';

import { recordAudit } from '~/utils/audit.server.ts';
import { ClassmojiService, getAuthSession } from '~/utils/db.server.ts';
import { impersonatorOf, isImpersonatedSession } from '~/utils/pageSections.server.ts';
import { sessionReadFailed } from '~/utils/sessionRead.server.ts';

import type { LexiconPageDeps } from './lexiconPage.server.ts';

type ServiceViewer = Parameters<typeof ClassmojiService.lexicon.listTerms>[0]['viewer'];
/** A term as `listTerms` views it, less what the page does not show. */
type PageTermView = Omit<
  Awaited<ReturnType<typeof ClassmojiService.lexicon.listTerms>>['terms'][number],
  'updatedAt'
>;

/** The real I/O behind the Lexicon page's loader (`lexiconPage.server.ts` holds the rule). */
export function lexiconPageDeps(): LexiconPageDeps {
  return {
    async getSession(request) {
      const authData = await getAuthSession(request).catch(sessionReadFailed);
      if (!authData?.userId) return null;
      return {
        userId: authData.userId,
        impersonated: isImpersonatedSession(authData),
        impersonatedBy: impersonatorOf(authData),
      };
    },

    async findClassroom(slug) {
      const classroom = await ClassmojiService.classroom.findBySlug(slug);
      return classroom
        ? { id: classroom.id, slug: classroom.slug, name: classroom.name, status: classroom.status }
        : null;
    },

    lexiconViewer: ({ userId, classroomId, roleCeiling }) =>
      ClassmojiService.lexicon.lexiconViewer({ userId, classroomId, roleCeiling }),

    // The service's own views, as this viewer sees them, without the
    // timestamp the page does not show.
    async listTerms({ classroomId, viewer, userId }) {
      const { terms } = await ClassmojiService.lexicon.listTerms({
        classroomId,
        viewer: viewer as ServiceViewer,
        userId,
      });
      return terms.map(({ updatedAt: _updatedAt, ...view }): PageTermView => view);
    },

    listModules: classroomId => ClassmojiService.lexicon.moduleChoices({ classroomId }),

    recordMemberOrNonMemberRefusal,

    async recordView(row, impersonatedBy) {
      await recordAudit(row, { impersonatedBy });
    },
  };
}
