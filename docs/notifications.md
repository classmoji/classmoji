# Notifications

How the notification system works today. The user-facing description is on
the site (`apps/site/src/content/docs/docs/instructors/notifications.mdx`);
this file is the code reference.

There are two channels: a bell in the webapp, and email. Every notification
writes a bell row; an email goes out only when the recipient's preference for
that type is on. There is no push or real-time delivery: the bell is read on
page load.

## Types

`enum NotificationType` in `packages/database/schema.prisma`. One preference
column per type on `NotificationPreference`.

| Type | Sent when | To | Sent from | Email default |
|---|---|---|---|---|
| `QUIZ_PUBLISHED` | A quiz opens to students | The classroom's students | `quizAssignment.service.ts` | on |
| `PAGE_PUBLISHED`, `PAGE_UNPUBLISHED` | A page's `is_draft` flips | The classroom's students | `page.service.ts` | off |
| `REPOSITORY_PUBLISHED`, `REPOSITORY_UNPUBLISHED` | A repository is published or unpublished | The classroom's students | `repository.service.ts` | on, off |
| `ASSIGNMENT_DUE_DATE_CHANGED` | The deadline of an assignment open to students changes | The classroom's students | `assignment.service.ts` | on |
| `ASSIGNMENT_GRADED` | An assignment's `grades_released` turns on | Students (and team members) whose work has a grade | `assignment.service.ts` | on |
| `TA_GRADING_ASSIGNED` | A grader is assigned to a submission | That grader | `gitRepoAssignmentGrader.service.ts`, `helper/index.ts` | on |
| `TA_REGRADE_ASSIGNED` | A student opens a regrade request | The submission's graders; for a quiz regrade, the accepted owners and teachers | `regradeRequest.service.ts` | on |
| `SUBMISSION_COMMENT` | The teaching team comments on a hand-in thread | The thread's student, or the team's accepted members | `assignmentSubmissionComment.service.ts` | on |
| `FEEDBACK_STATUS_CHANGED` | A feedback-board post's status changes or gets a public note | The post's followers, except the person who made the change (no classroom) | `feedback.service.ts` | on |
| `FEEDBACK_REPLY` | Someone else comments on a feedback-board post | The post's author (no classroom) | `feedback.service.ts` | on |

"The classroom's students" is `notification.getStudentsInClassroom`: accepted
STUDENT memberships, never the test student. A student's own hand-in
comment notifies nobody.

## Data model

- `Notification` (`notifications`): one row per recipient and event: `user_id`,
  optional `classroom_id`, `type`, `resource_type`, `resource_id`, `title`,
  `metadata`, `read_at`, `expires_at`. Rows expire 30 days after creation
  (`TTL_DAYS`).
- `NotificationPreference` (`notification_preferences`): one row per user, a
  boolean `email_<type>` column per type. A user without a row gets the
  defaults (`DEFAULT_PREFS` in the service, the same as the column defaults);
  the row is created the first time the settings page loads.

Preferences govern email only. The bell always gets the row.

## Service

`packages/services/src/classmoji/notification.service.ts`
(`ClassmojiService.notification`, also exported as `notificationService`):

- `createNotifications({ type, classroomId, recipientUserIds, resourceType,
  resourceId, title, metadata, email })`: dedupes recipients, writes the bell
  rows in one `createMany`, then prepares the emails without awaiting them.
  `email: false` writes the rows and sends nothing, whatever the preferences
  (a grade release the teacher asked to keep quiet).
- `runSafely(label, fn)`: wraps a caller's notification step.
- `getForBell(userId, limit = 50)`, `markRead`, `markAllRead`, `dismiss`.
- `getPreferences`, `updatePreferences`.
- `getStudentsInClassroom`, `getStudentsForRepository`,
  `getStudentsForAssignment`: recipient lookups.

**A notification never fails the action that caused it.** Failures in creating
rows, preparing emails or enqueueing them are logged, reported with
`reportError` (surfaces `notify.*`) and swallowed.

Notifications are written by the shared services, so a change made through the
MCP notifies exactly as the same change on the web does.

## Email

`createNotifications` loads the recipients that have an email address, drops
those whose preference for the type is off, and renders each message with
`renderEmail` (`packages/services/src/classmoji/notificationEmails.ts`). Every
notification email uses one Resend template, alias `notification`, with the
variables `SUBJECT`, `PREHEADER`, `MESSAGE_HTML`, `MESSAGE_TEXT`, `ACTION_URL`
and `PREFS_URL` (the settings page below). Templates are published to Resend
by `packages/services/src/emails/sync-templates.mjs`.

All messages of one notification are enqueued as a single run of the
`send_batch_email` Trigger.dev task (`packages/tasks/src/workflows/email.ts`),
which sends them to Resend in batches of at most 100 with an idempotency key
per batch. The task needs `RESEND_API_KEY` in the Trigger.dev environment.

## The bell

- Loader: `apps/webapp/app/routes/_user/route.tsx` calls `getForBell` and
  returns `notifications`, `unreadCount` and the user's roles per classroom.
- Component: `apps/webapp/app/components/features/notifications/`
  (`NotificationBell.tsx`; `notificationLinks.ts` builds the link for a row).
- A row links into the view of the role the notification is aimed at (a
  student type opens under `/student` even for someone who also holds a staff
  role there), otherwise the person's highest role. Feedback rows open
  `/feedback/p/:id`. A row with no known target is marked read without
  navigating.
- Quiz rows (`QUIZ_PUBLISHED`, and `ASSIGNMENT_DUE_DATE_CHANGED` for a quiz
  assignment) from a classroom where quizzes are not visible
  (`entitlement.quizzesVisible`) are left out of the list and the unread
  count. The rows stay stored and come back if the classroom qualifies again.

## Routes

All three require a signed-in user (`requireAuth`) and act only on that user's
own rows.

| Route | What it does |
|---|---|
| `api.notifications.read` | POST `ids` (JSON array) marks those read; `all=true` marks every one read |
| `api.notifications.dismiss` | POST `ids` deletes those rows |
| `_user.settings.notifications` (`/settings/notifications`) | Reads and saves the email preferences. The two repository switches are hidden for a person whose every student class has no student repositories. |

## Cleanup

`cleanup-expired-notifications` (`packages/tasks/src/workflows/notifications.ts`),
a Trigger.dev schedule at 03:15 UTC daily, deletes rows past `expires_at`.
`getForBell` also ignores expired rows that have not been deleted yet.

## Adding a type

1. Add the value to `NotificationType` and an `email_<type>` column to
   `NotificationPreference`, with a migration.
2. Add it to `PREF_FIELD_BY_TYPE` and `DEFAULT_PREFS` in the service, and a
   subject and body in `notificationEmails.ts`.
3. Add its switch to `_user.settings.notifications`, and its link to
   `notificationLinks.ts` (including which role's view it opens in).
4. Call `createNotifications` from the shared service that makes the change,
   inside `runSafely` or an equivalent guard.
5. Update the site's notifications page.
