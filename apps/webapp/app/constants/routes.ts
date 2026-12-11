/**
 * Defines the routes in the application.
 */

import {
  IconFolder,
  IconUsers,
  IconUserCheck,
  IconSettings,
  IconUsersGroup,
  IconNumber,
  IconCoin,
  IconRotate,
  IconRobot,
  IconPresentation,
  IconBook,
  IconChecklist,
  IconClipboardList,
  IconStack2,
  IconLifebuoy,
  IconForms,
  IconMessageChatbot,
} from '@tabler/icons-react';
import { IconCalendar, IconLayoutDashboard } from '~/components/ui/display/tablerIcons';

/**
 * Route categories for organized navigation
 */
export const routeCategories = {
  content: {
    label: 'Content',
    // Assignments, Repositories, Quizzes and Forms are grouped together
    // (coursework); Slides sits just above Pages, which is LAST on purpose:
    // it is the class's reading surface (its front page, docked), not a
    // task list, so it sits after everything else.
    items: ['modules', 'assignments', 'repositories', 'quizzes', 'forms', 'slides', 'pages'],
  },
  assessment: {
    label: 'Assessment',
    items: ['grading', 'grades', 'regrade-requests', 'tokens', 'ask-moji'],
  },
  people: {
    label: 'People',
    items: ['students', 'teams', 'staff'],
  },
  settings: {
    label: 'Settings',
    items: ['settings', 'memberSettings', 'support'],
  },
};

/**
 * Defines the routes and their corresponding details.
 */
export const routes = {
  dashboard: {
    link: '/dashboard',
    label: 'Dashboard',
    icon: IconLayoutDashboard,
    roles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
  },

  // Calendar - shown under dashboard
  calendar: {
    link: '/calendar',
    label: 'Calendar',
    icon: IconCalendar,
    roles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
  },

  // Content
  modules: {
    link: '/modules',
    label: 'Modules',
    icon: IconStack2,
    // OWNER always sees Modules to build them; every other role only when
    // the instructor enables it (gated by show_modules in CommonLayout).
    roles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
    category: 'content',
  },
  assignments: {
    link: '/assignments',
    label: 'Assignments',
    icon: IconClipboardList,
    // OWNER and TEACHER get the exact same read-only, classroom-wide view
    // (requireClassroomStaff gates the shared loader; teacher.$class_.assignments
    // re-exports it). Assistant parity is a later step.
    roles: ['OWNER', 'TEACHER', 'STUDENT'],
    category: 'content',
  },
  repositories: {
    link: '/repos',
    label: 'Repositories',
    icon: IconFolder,
    // Students see their own (and their teams') repositories here, including
    // ones handed out without an assignment.
    roles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
    category: 'content',
  },
  slides: {
    link: '/slides',
    label: 'Slides',
    icon: IconPresentation,
    // Students reach decks through their module. The entry stays in their
    // list only for a classroom with no modules, where CommonLayout shows it
    // so the decks are not stranded; otherwise it hides for STUDENT.
    roles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
    category: 'content',
  },
  pages: {
    link: '/pages',
    label: 'Pages',
    icon: IconBook,
    // One entry for everyone, but it lands somewhere different per role: staff
    // get the page CMS list, students get the class front page docked (or the
    // list of published pages when none is chosen). The sidebar has no entry
    // per page. CommonLayout hides this entry from non-owners when the class
    // turns Pages off (`show_pages`) or has no readable pages, the same way
    // Modules hides.
    roles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
    category: 'content',
  },
  forms: {
    link: '/forms',
    label: 'Forms',
    icon: IconForms,
    // Staff-only and management-only: the entry opens the forms LIST, which is
    // a webapp screen (`admin.$class.forms` and its `/teacher` twin). Only the
    // builder and the responses view still live in apps/pages, behind the
    // `forms_.$` redirect. Students reach a classroom form by its link or a
    // module item, never through this nav item — there is no student forms
    // list in v1.
    roles: ['OWNER', 'TEACHER'],
    isProTier: true,
    category: 'content',
  },

  // Assessment
  quizzes: {
    link: '/quizzes',
    label: 'Quizzes',
    icon: IconRobot,
    // Staff management list. A student reaches a quiz from its module or the
    // Assignments page, where a quiz assignment sits with its deadline.
    roles: ['OWNER', 'TEACHER', 'ASSISTANT'],
    isProTier: true,
    category: 'assessment',
  },
  grades: {
    link: '/grades',
    label: 'Gradebook',
    icon: IconNumber,
    // Letter grades and per-student comments are a teaching-staff surface:
    // OWNER and TEACHER, matching the gate on the grades route itself. The
    // per-grader queue below is the assistant's assessment entry.
    roles: ['OWNER', 'TEACHER'],
    category: 'assessment',
  },
  grading: {
    link: '/grading',
    label: 'Grading',
    icon: IconChecklist,
    // Any teaching-team role can be flagged as a grader, not just assistants.
    roles: ['OWNER', 'TEACHER', 'ASSISTANT'],
    category: 'assessment',
  },
  'regrade-requests': {
    link: '/regrade-requests',
    label: 'Regrade/Resubmit',
    icon: IconRotate,
    roles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
    category: 'assessment',
  },

  // People
  students: {
    link: '/students',
    label: 'Students',
    icon: IconUsers,
    // Reading the roster is a teaching-team right, so the whole team gets the
    // entry; for non-owners it resolves to their own prefix, which re-exports
    // the admin loader and its OWNER-only field split.
    roles: ['OWNER', 'TEACHER', 'ASSISTANT'],
    category: 'people',
  },
  teams: {
    link: '/teams',
    label: 'Teams',
    icon: IconUsersGroup,
    roles: ['OWNER'],
    category: 'people',
  },
  staff: {
    link: '/staff',
    label: 'Teaching Staff',
    icon: IconUserCheck,
    // Seeing who is on the team is a teaching-team right, so the whole team
    // gets the entry; for non-owners it resolves to their own prefix, which
    // re-exports the admin loader (read only — no action lives there).
    roles: ['OWNER', 'TEACHER', 'ASSISTANT'],
    category: 'people',
  },

  // Assessment (continued)
  tokens: {
    link: '/tokens',
    label: 'Extension Tokens',
    icon: IconCoin,
    roles: ['OWNER', 'STUDENT'],
    category: 'assessment',
  },

  // Ask Moji insights: usage and the feedback review, for the classroom's
  // owners and teachers (the routes' own gate; assistants are refused). Pro,
  // and shown only where Ask Moji is available in the classroom.
  'ask-moji': {
    link: '/ask-moji',
    label: 'Ask Moji Insights',
    icon: IconMessageChatbot,
    roles: ['OWNER', 'TEACHER'],
    isProTier: true,
    category: 'assessment',
  },

  // Settings
  settings: {
    link: '/settings/general',
    label: 'Class Settings',
    icon: IconSettings,
    roles: ['OWNER'],
    category: 'settings',
  },
  support: {
    link: '/support',
    label: 'Help & Feedback',
    icon: IconLifebuoy,
    roles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
    category: 'settings',
  },
};
