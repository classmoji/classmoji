import { isSlugOrId } from '@classmoji/utils';

import { ClassmojiService, getAuthSession } from '~/utils/db.server.ts';
import { sessionReadFailed } from '~/utils/sessionRead.server.ts';
import { findClassroomRole } from '~/utils/classroomRole.server.ts';

/**
 * GET /api/pages/:classroomSlug
 * Returns list of pages for the classroom, filtered by user role
 */
export const loader = async ({
  params,
  request,
}: {
  params: Record<string, string | undefined>;
  request: Request;
}) => {
  const classroomSlug = params.classroomSlug!;

  // Fetch classroom
  const classroom = isSlugOrId(classroomSlug)
    ? await ClassmojiService.classroom.findBySlug(classroomSlug)
    : null;
  if (!classroom) {
    return Response.json({ error: 'Classroom not found' }, { status: 404 });
  }

  // Get auth (optional for public access; a failed read shows public pages only)
  const authData = await getAuthSession(request).catch(sessionReadFailed);

  let pages: Awaited<ReturnType<typeof ClassmojiService.page.findByClassroomId>> = [];

  if (authData) {
    // Their role: the highest of the rows they hold in this classroom.
    const role = await findClassroomRole({ userId: authData.userId, classroomId: classroom.id });

    if (role) {
      if (role === 'OWNER' || role === 'TEACHER') {
        // Admins see all pages including drafts
        pages = await ClassmojiService.page.findByClassroomId(classroom.id, {
          includeClassroom: false,
        });
      } else {
        // Students/assistants see published pages only
        const allPages = await ClassmojiService.page.findByClassroomId(classroom.id, {
          includeClassroom: false,
        });
        pages = allPages.filter(p => !p.is_draft);
      }
    }
  }

  if (pages.length === 0) {
    // Public users see public non-draft pages
    const allPages = await ClassmojiService.page.findByClassroomId(classroom.id, {
      includeClassroom: false,
    });
    pages = allPages.filter(p => p.is_public && !p.is_draft);
  }

  return Response.json({
    pages: pages.map(p => ({
      id: p.id,
      title: p.title,
      slug: p.slug,
      is_draft: p.is_draft,
      is_public: p.is_public,
    })),
  });
};
