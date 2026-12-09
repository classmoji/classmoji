import { getAuthSession } from '@classmoji/auth/server';
import { checkAuth } from '~/utils/helpers';
import { ClassmojiService, type CreateNativeOutcome } from '@classmoji/services';
import { ActionTypes } from '~/constants';
import { auditActor } from '~/utils/auditActor.server';
import { limitPayload } from './activeClassGate.server';

/**
 * The create wizard's answer for a create's outcome
 * (`ClassmojiService.classroomCreate`): the classroom to open, or the refusal
 * the page shows. The active-class limit carries the classes that hold the
 * slot (possibly none), so the page can offer "Archive X and continue".
 */
export const createResponse = (outcome: CreateNativeOutcome) => {
  if (!outcome.ok) {
    return outcome.reason === 'active_class_limit'
      ? limitPayload(outcome.message, outcome.activeClassrooms ?? [])
      : { error: outcome.message };
  }
  return {
    success: outcome.successMessage,
    action: ActionTypes.CREATE_CLASSROOM,
    classroomSlug: outcome.classroom.slug,
    activation_warning: outcome.activationWarning,
    import_job_id: outcome.importJobId,
    import_warnings: outcome.importWarnings,
    /** Source org login when its GitHub App installation was unreachable, else null. */
    import_github_unavailable: outcome.unreachableSourceOrg,
  };
};

export const action = checkAuth(async ({ request }: { request: Request }) => {
  const authData = await getAuthSession(request);
  const body = await request.json();

  if (!authData) {
    return { error: ClassmojiService.classroomCreate.GITHUB_REQUIRED_MESSAGE };
  }

  // The creator becomes OWNER of the classroom about to be made: its CREATE
  // row is theirs, and so are the import's rows and an archive swap's, each
  // under its own tool.
  const actor = await auditActor(
    request,
    { userId: authData.userId, membership: { role: 'OWNER' } },
    'web:classroom.create'
  );
  const tools = {
    import: 'web:classroom.import',
    archiveAndContinue: 'web:classroom.create_archive_and_continue',
  };

  // A classroom with no git host: name, slug and time zone only.
  if (body?.intent === 'create-native') {
    return createResponse(
      await ClassmojiService.classroomCreate.createNative({
        userId: authData.userId,
        name: body.name,
        slug: body.slug,
        timezone: body.timezone,
        archiveClassroomId: body.archiveClassroomId,
        actor,
        tools,
      })
    );
  }

  // A GitLab classroom: its own lean path (connection + group + subgroup).
  if (body?.intent === 'create-gitlab') {
    return createResponse(
      await ClassmojiService.classroomCreate.createGitlab({
        userId: authData.userId,
        groupId: body.group_id,
        name: body.name,
        slug: body.slug,
        timezone: body.timezone,
        importConfig: body.importConfig,
        archiveClassroomId: body.archiveClassroomId,
        actor,
        tools,
      })
    );
  }

  return createResponse(
    await ClassmojiService.classroomCreate.createGithub({
      userId: authData.userId,
      githubToken: authData.token ?? null,
      gitOrgId: body?.git_org_id,
      name: body?.name,
      slug: body?.slug,
      contentRepo: body?.content_repo,
      timezone: body?.timezone,
      importConfig: body?.importConfig,
      archiveClassroomId: body?.archiveClassroomId,
      actor,
      tools,
    })
  );
});
