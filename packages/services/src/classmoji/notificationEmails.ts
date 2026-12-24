import type { NotificationType } from '@classmoji/database/client';
import { appUrl, escapeHtml } from '../emails/escape.ts';

interface EmailContext {
  type: NotificationType;
  title: string;
  classroomName: string | null;
  /** The classroom's slug, for a button that opens the thing itself. */
  classroomSlug?: string | null;
  resourceType: string;
  resourceId: string;
  recipientName: string | null;
  metadata?: Record<string, unknown>;
}

/** Variables for the Resend template with alias `notification`. */
export interface NotificationEmail {
  template: {
    id: 'notification';
    variables: {
      SUBJECT: string;
      PREHEADER: string;
      MESSAGE_HTML: string;
      MESSAGE_TEXT: string;
      ACTION_URL: string;
      PREFS_URL: string;
    };
  };
}

const SUBJECT_PREFIX = '[Classmoji]';

const subjectFor = (ctx: EmailContext): string => {
  const scope = ctx.classroomName ? ` ${ctx.classroomName}` : '';
  switch (ctx.type) {
    case 'ASSIGNMENT_DUE_DATE_CHANGED':
      return `${SUBJECT_PREFIX}${scope} - Due date changed`;
    case 'ASSIGNMENT_GRADED':
      return `${SUBJECT_PREFIX}${scope} - Assignment graded`;
    case 'TA_GRADING_ASSIGNED':
      return `${SUBJECT_PREFIX}${scope} - New grading assignment`;
    case 'TA_REGRADE_ASSIGNED':
      return `${SUBJECT_PREFIX}${scope} - New regrade request`;
    case 'FEEDBACK_STATUS_CHANGED':
      return `${SUBJECT_PREFIX} Update on: ${ctx.title}`;
    case 'FEEDBACK_REPLY':
      return `${SUBJECT_PREFIX} New reply on: ${ctx.title}`;
    case 'SUBMISSION_COMMENT':
      return `${SUBJECT_PREFIX}${scope} - New comment`;
    default:
      // QUIZ_PUBLISHED, PAGE_(UN)PUBLISHED, REPOSITORY_(UN)PUBLISHED — the verb
      // is carried in `title` by the caller. A default also means a new enum
      // member can no longer produce the literal subject "undefined".
      return `${SUBJECT_PREFIX}${scope} - ${ctx.title}`;
  }
};

/** The team's public note on a status change, when there is one. */
const statusNote = (ctx: EmailContext): string | null =>
  typeof ctx.metadata?.note === 'string' && ctx.metadata.note.trim() ? ctx.metadata.note : null;

/** The status a feedback post moved to, as shown on the board ("In progress"). */
const statusLabel = (ctx: EmailContext): string =>
  typeof ctx.metadata?.status_label === 'string' ? ctx.metadata.status_label : 'updated';

/**
 * What a regrade notice names, and whether it is a quiz request. A quiz
 * request (no assigned graders: the classroom's owners and teachers get it)
 * names the quiz and, when the notice carries `metadata.attempt_number`, the
 * attempt; `metadata.quiz_name` overrides the title. Otherwise the title,
 * without the in-app list's "Regrade request: " prefix (the sentence already
 * says it is a regrade request). Never a grade.
 */
const regradeSubject = (ctx: EmailContext): { name: string; quiz: boolean } => {
  const quiz = ctx.metadata?.target === 'quiz' || typeof ctx.metadata?.quiz_name === 'string';
  const base =
    typeof ctx.metadata?.quiz_name === 'string'
      ? ctx.metadata.quiz_name
      : ctx.title.replace(/^Regrade request:\s*/, '');
  const attempt = ctx.metadata?.attempt_number;
  return {
    name: quiz && typeof attempt === 'number' ? `${base} (attempt ${attempt})` : base,
    quiz,
  };
};

/**
 * The student page a notice is about, as a path in the app, or null where the
 * email has no better place to send its reader than the app itself. Only the
 * notices sent to students about an assignment or its repository: the same
 * destinations the bell uses (`notificationLinks.ts` in the webapp).
 */
const studentPathFor = (ctx: EmailContext): string | null => {
  if (!ctx.classroomSlug) return null;
  const base = `/student/${encodeURIComponent(ctx.classroomSlug)}`;
  const assignmentPath = (id: string) => `${base}/assignments?assignment=${encodeURIComponent(id)}`;
  if (ctx.type === 'ASSIGNMENT_DUE_DATE_CHANGED' && ctx.resourceType === 'assignment') {
    return assignmentPath(ctx.resourceId);
  }
  if (ctx.type === 'REPOSITORY_PUBLISHED' && ctx.resourceType === 'repository') {
    const assignmentId = ctx.metadata?.assignment_id;
    return typeof assignmentId === 'string' && assignmentId
      ? assignmentPath(assignmentId)
      : `${base}/repos`;
  }
  // A comment on a file upload submission opens its page, where the thread is.
  if (ctx.type === 'SUBMISSION_COMMENT' && ctx.resourceType === 'handin') {
    return `${base}/handins/${encodeURIComponent(ctx.resourceId)}`;
  }
  return null;
};

/** The assignment a comment notice is about, by its title. */
const commentSubject = (ctx: EmailContext): string => {
  const title = ctx.metadata?.assignment_title;
  return typeof title === 'string' && title ? title : 'your submission';
};

/**
 * Where the email's button goes: the post itself for feedback; the assignment
 * for a student's assignment and repository notices, through `/?redirect=` so
 * a reader who is signed out lands there after signing in; else the app.
 */
const actionUrlFor = (ctx: EmailContext): string => {
  if (ctx.type === 'FEEDBACK_STATUS_CHANGED' || ctx.type === 'FEEDBACK_REPLY') {
    return `${appUrl()}/feedback/p/${encodeURIComponent(ctx.resourceId)}`;
  }
  const path = studentPathFor(ctx);
  return path
    ? `${appUrl()}/?redirect=${encodeURIComponent(path)}`
    : `${appUrl()}/select-organization`;
};

const formatDate = (value: unknown): string | null => {
  if (!value) return null;
  const d = new Date(String(value));
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
};

/**
 * The message as one plain sentence, with nothing escaped. Used for the
 * text/plain alternative, where entities would render literally as "&lt;".
 */
const sentenceFor = (ctx: EmailContext): string => {
  const cls = ctx.classroomName ?? 'your classroom';
  switch (ctx.type) {
    case 'ASSIGNMENT_DUE_DATE_CHANGED':
      return `The due date for ${ctx.title} in ${cls} has changed.`;
    case 'ASSIGNMENT_GRADED':
      return `Your submission for ${ctx.title} in ${cls} has been graded.`;
    case 'TA_GRADING_ASSIGNED':
      return `You have been assigned to grade ${ctx.title} in ${cls}.`;
    case 'TA_REGRADE_ASSIGNED': {
      const { name, quiz } = regradeSubject(ctx);
      return quiz
        ? `A student asked for a regrade of ${name} in ${cls}.`
        : `A regrade request for ${name} in ${cls} has been assigned to you.`;
    }
    case 'FEEDBACK_STATUS_CHANGED': {
      const note = statusNote(ctx);
      return `"${ctx.title}", a post you follow on the Classmoji feedback board, is now ${statusLabel(ctx)}.${
        note ? `\n\n${note}` : ''
      }`;
    }
    case 'FEEDBACK_REPLY':
      return `Someone replied to "${ctx.title}", your post on the Classmoji feedback board.`;
    case 'SUBMISSION_COMMENT':
      // `metadata.assignment_title` only: the comment's text is never emailed.
      return `Your teaching team left a comment on ${commentSubject(ctx)} in ${cls}.`;
    default:
      return `${ctx.title} in ${cls}.`;
  }
};

/**
 * The message body, pre-rendered into a single already-escaped HTML fragment.
 * Resend templates have no conditionals, so all nine notification types resolve
 * here rather than branching in the template.
 */
const bodyFor = (ctx: EmailContext): string => {
  const cls = escapeHtml(ctx.classroomName ?? 'your classroom');
  const title = escapeHtml(ctx.title);

  switch (ctx.type) {
    case 'ASSIGNMENT_DUE_DATE_CHANGED': {
      const oldDate = formatDate(ctx.metadata?.previous_deadline);
      const newDate = formatDate(ctx.metadata?.new_deadline);
      return `<p style="margin-top:0;">The due date for <strong>${title}</strong> in <strong>${cls}</strong> has changed.</p>${
        oldDate ? `<p>Previous: ${escapeHtml(oldDate)}</p>` : ''
      }${newDate ? `<p style="margin-bottom:0;">New: <strong>${escapeHtml(newDate)}</strong></p>` : ''}`;
    }
    case 'ASSIGNMENT_GRADED':
      return `<p style="margin-top:0; margin-bottom:0;">Your submission for <strong>${title}</strong> in <strong>${cls}</strong> has been graded.</p>`;
    case 'TA_GRADING_ASSIGNED':
      return `<p style="margin-top:0; margin-bottom:0;">You've been assigned to grade <strong>${title}</strong> in <strong>${cls}</strong>.</p>`;
    case 'TA_REGRADE_ASSIGNED': {
      const { name, quiz } = regradeSubject(ctx);
      return quiz
        ? `<p style="margin-top:0; margin-bottom:0;">A student asked for a regrade of <strong>${escapeHtml(name)}</strong> in <strong>${cls}</strong>.</p>`
        : `<p style="margin-top:0; margin-bottom:0;">A regrade request for <strong>${escapeHtml(name)}</strong> in <strong>${cls}</strong> has been assigned to you.</p>`;
    }
    case 'FEEDBACK_STATUS_CHANGED': {
      const note = statusNote(ctx);
      return `<p style="margin-top:0;${note ? '' : ' margin-bottom:0;'}"><strong>${title}</strong>, a post you follow on the Classmoji feedback board, is now <strong>${escapeHtml(statusLabel(ctx))}</strong>.</p>${
        note ? `<p style="margin-bottom:0; white-space:pre-line;">${escapeHtml(note)}</p>` : ''
      }`;
    }
    case 'FEEDBACK_REPLY':
      return `<p style="margin-top:0; margin-bottom:0;">Someone replied to <strong>${title}</strong>, your post on the Classmoji feedback board.</p>`;
    case 'SUBMISSION_COMMENT':
      return `<p style="margin-top:0; margin-bottom:0;">Your teaching team left a comment on <strong>${escapeHtml(commentSubject(ctx))}</strong> in <strong>${cls}</strong>.</p>`;
    default:
      return `<p style="margin-top:0; margin-bottom:0;"><strong>${title}</strong> in <strong>${cls}</strong>.</p>`;
  }
};

export const renderEmail = (ctx: EmailContext): NotificationEmail => {
  const greetingHtml = ctx.recipientName
    ? `<p style="margin-top:0;">Hi ${escapeHtml(ctx.recipientName)},</p>`
    : '';
  const greetingText = ctx.recipientName ? `Hi ${ctx.recipientName},\n\n` : '';
  const sentence = sentenceFor(ctx);

  return {
    template: {
      id: 'notification',
      variables: {
        // Subject is a mail header, not HTML — escaping it would surface
        // literal "&amp;" in the inbox.
        SUBJECT: subjectFor(ctx),
        // Lands in a hidden <div>, so it is escaped.
        PREHEADER: escapeHtml(sentence),
        MESSAGE_HTML: `${greetingHtml}${bodyFor(ctx)}`,
        // The template supplies its own text/plain body from this. Without it
        // Resend derives text from the HTML before substitution and leaks raw
        // <p> tags into the plain part.
        MESSAGE_TEXT: `${greetingText}${sentence}`,
        ACTION_URL: actionUrlFor(ctx),
        PREFS_URL: `${appUrl()}/settings/notifications`,
      },
    },
  };
};
