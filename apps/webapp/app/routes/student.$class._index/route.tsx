import { redirect } from 'react-router';
import type { Route } from './+types/route';
import { ClassmojiService } from '@classmoji/services';
import { requireStudentAccess } from '~/utils/helpers';
import { staffRedirectFromStudentRoute } from '~/utils/studentRouteRedirect.server';

/**
 * Student classroom index route - redirects to configured default page
 *
 * Handles redirect logic for `/student/{classSlug}` to the classroom's
 * configured default landing page (dashboard or a specific page). A stored
 * `repositories` value from before that screen was removed falls through to
 * the dashboard like any other unknown value.
 */
export const loader = async ({ params, request, url }: Route.LoaderArgs) => {
  let classroom;

  try {
    const result = await requireStudentAccess(request, params.class!, {
      resourceType: 'CLASSROOM',
      action: 'view_default_page',
    });
    classroom = result.classroom;
  } catch (error: unknown) {
    // Staff go to their own section's dashboard, as the layout sends them
    // (#403). The layout's redirect normally wins; this keeps the index from
    // sending them to / if it ever doesn't.
    const staffRedirect = await staffRedirectFromStudentRoute(
      { request, url },
      params.class!,
      error
    );
    if (staffRedirect) return staffRedirect;
    // If auth fails (401/403), redirect to home instead of showing error
    if (error instanceof Response && (error.status === 401 || error.status === 403)) {
      return redirect('/');
    }
    throw error;
  }

  const defaultPage = (classroom.settings?.default_student_page as string) || 'dashboard';

  // Dashboard is the ultimate fallback
  if (defaultPage === 'dashboard') {
    return redirect('dashboard');
  }

  // Specific page - verify it exists and is visible to students
  if (defaultPage.startsWith('page:')) {
    const pageId = defaultPage.replace('page:', '');

    try {
      const page = await ClassmojiService.page.findById(pageId, {
        includeClassroom: false,
      });

      // Only redirect to a page of this classroom that is published and in
      // the student menu.
      if (
        page &&
        page.classroom_id === classroom.id &&
        page.show_in_student_menu &&
        !page.is_draft
      ) {
        return redirect(`pages/${page.id}`);
      }
    } catch {
      // Page not found or error - fall through to dashboard
    }
  }

  // Fallback to dashboard for any invalid/missing configuration
  return redirect('dashboard');
};

// No component needed - this route only handles redirects
export default function StudentClassroomIndex() {
  return null;
}
