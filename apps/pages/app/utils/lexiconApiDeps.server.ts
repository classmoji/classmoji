import { auditActor } from '@classmoji/auth/audit-actor';
import {
  recordMemberOrNonMemberRefusal,
  recordMutationRefusal,
  recordRefusal,
} from '@classmoji/auth/refusal-audit';
import type { Role } from '@classmoji/database/client';
import { isTermId } from '@classmoji/utils';

import { pageMutationBlocked } from './auth.server.ts';
import { ClassmojiService, getAuthSession, prisma } from './db.server.ts';
import type {
  LexiconApiDeps,
  LexiconApiPage,
  LexiconApiServiceError,
} from './lexiconApi.server.ts';
import { impersonatorOf, isImpersonatedSession } from './pageSections.server.ts';

type ServiceViewer = Parameters<typeof ClassmojiService.lexicon.listCards>[0]['viewer'];

/**
 * The real I/O behind `/api/lexicon` and `/api/lexicon-know`
 * (`lexiconApi.server.ts`, which holds every rule). Each change goes through
 * `ClassmojiService.lexicon`, which writes its audit row for the actor the
 * handler builds with `auditActor`.
 */
export function lexiconApiDeps(): LexiconApiDeps {
  return {
    async getSession(request) {
      const authData = await getAuthSession(request);
      if (!authData?.userId) return null;
      return {
        userId: authData.userId,
        impersonated: isImpersonatedSession(authData),
        impersonatedBy: impersonatorOf(authData),
      };
    },

    async findPage(pageId) {
      const page = await ClassmojiService.page.findById(pageId, { includeClassroom: true });
      return (page as unknown as LexiconApiPage | null) ?? null;
    },

    async findClassroomBySlug(slug) {
      const classroom = await ClassmojiService.classroom.findBySlug(slug);
      return classroom ? { id: classroom.id, status: classroom.status } : null;
    },

    lexiconViewer: args => ClassmojiService.lexicon.lexiconViewer(args),

    listCards: ({ classroomId, viewer, q, limit }) =>
      ClassmojiService.lexicon.listCards({
        classroomId,
        viewer: viewer as ServiceViewer,
        q,
        limit,
      }),

    createTerm: async ({ classroomId, input, actor }) =>
      ClassmojiService.lexicon.cardOfView(
        await ClassmojiService.lexicon.createTerm({
          classroomId,
          input: input as unknown as Parameters<
            typeof ClassmojiService.lexicon.createTerm
          >[0]['input'],
          actor,
        })
      ),

    updateTerm: async ({ classroomId, termId, input, actor }) =>
      ClassmojiService.lexicon.cardOfView(
        (await ClassmojiService.lexicon.updateTerm({ classroomId, termId, input, actor })).term
      ),

    async deleteTerm({ classroomId, termId, actor }) {
      const { deleted, usedOnPages } = await ClassmojiService.lexicon.deleteTerm({
        classroomId,
        termId,
        actor,
      });
      if (deleted || !isTermId(termId)) return { deleted, usedOnPages };
      // Nothing deleted: one id-only read, on this path only, tells another
      // classroom's term (recorded) from a missing one.
      const row = await prisma.lexiconTerm.findUnique({
        where: { id: termId },
        select: { classroom_id: true },
      });
      return {
        deleted: false,
        usedOnPages: 0,
        otherClassroom: Boolean(row && row.classroom_id !== classroomId),
      };
    },

    setKnown: args => ClassmojiService.lexicon.setKnown(args),

    auditActor: (request, gate, tool) =>
      auditActor(
        request,
        { userId: gate.userId, membership: { role: gate.membership.role as Role } },
        tool
      ),

    recordRefusal,
    recordMemberOrNonMemberRefusal,
    recordMutationRefusal,
    // The page row's status is the classroom's own enum value.
    pageMutationBlocked: pageMutationBlocked as LexiconApiDeps['pageMutationBlocked'],

    isLexiconError: (error): error is LexiconApiServiceError =>
      ClassmojiService.lexicon.isLexiconError(error),
  };
}
