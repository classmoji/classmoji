import { recordMemberOrNonMemberRefusal } from '@classmoji/auth/refusal-audit';

import { recordAudit } from '~/utils/audit.server.ts';
import { ClassmojiService, getAuthSession } from '~/utils/db.server.ts';
import { impersonatorOf, isImpersonatedSession } from '~/utils/pageSections.server.ts';
import { sessionReadFailed } from '~/utils/sessionRead.server.ts';

import type { LexiconPageDeps } from './lexiconPage.server.ts';

type ServiceViewer = Parameters<typeof ClassmojiService.lexicon.listTerms>[0]['viewer'];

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

    async listTerms({ classroomId, viewer, userId }) {
      const { terms } = await ClassmojiService.lexicon.listTerms({
        classroomId,
        viewer: viewer as ServiceViewer,
        userId,
      });
      return terms.map(view => ({
        id: view.id,
        term: view.term,
        aliases: view.aliases,
        definition: view.definition,
        example: view.example,
        module: view.module,
        related: view.related,
        known: view.known,
        pages: view.pages,
      }));
    },

    async listModules({ id, slug }) {
      const modules = await ClassmojiService.module.findByClassroomSlug(slug);
      return modules
        .filter(module => module.classroom_id === id)
        .map(module => ({ id: module.id, title: module.title }));
    },

    recordMemberOrNonMemberRefusal,

    async recordView(row, impersonatedBy) {
      await recordAudit(row, { impersonatedBy });
    },
  };
}
