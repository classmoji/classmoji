import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Modal } from 'antd';

import { namedAction } from '~/utils/namedAction.server';
import { redirect, useParams } from 'react-router';
import type { ShouldRevalidateFunctionArgs } from 'react-router';

import { useGlobalFetcher, useDisclosure } from '~/hooks';
import { useGitWeb } from '~/hooks/useGitWeb';
import { ClassmojiService } from '@classmoji/services';
import { getAuthSession } from '@classmoji/auth/server';
import { ActionTypes } from '~/constants';
import { requireClassroomAdmin, assertClassroomMutationAllowed } from '~/utils/routeAuth.server';
import {
  CLASSROOM_REMOVE_IMPERSONATION_MESSAGE,
  GITHUB_CLEANUP_IMPERSONATION_MESSAGE,
  isImpersonatingSession,
} from '~/utils/impersonationSession';
import { isNativeClassroom } from '@classmoji/utils';
import type { Route } from './+types/route';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';

// DB-only read: the exact cleanup plan the action would execute, so the modal
// can show it before the user confirms. No GitHub calls — same plan, one source.
export const loader = async ({ request, params }: Route.LoaderArgs) => {
  const { classroom } = await requireClassroomAdmin(request, params.class!, {
    resourceType: 'SETTINGS',
    action: 'view_delete_plan',
  });

  const { artifacts, withheld } = await ClassmojiService.classroom.getClassroomGitHubArtifactPlan(
    classroom.id
  );
  // Removal is off while viewing as another user (see the action).
  const impersonating = isImpersonatingSession(await getAuthSession(request));
  return { artifacts, withheld, impersonating };
};

// Any mutation revalidates this loader by default, and the plan is a pure DB read
// that only matters while the modal is open. So: revalidate on a FAILED delete (the
// modal stays open for a retry and the plan may have changed), and skip otherwise —
// including the global fetcher's reset POST and every unrelated mutation elsewhere in
// the app, none of which can affect this plan. A SUCCESSFUL delete redirects, which
// unmounts this route, so its loader never runs against the deleted classroom.
export const shouldRevalidate = ({ actionResult }: ShouldRevalidateFunctionArgs) =>
  Boolean(actionResult?.error);

const DangerZone = ({ loaderData }: Route.ComponentProps) => {
  const { artifacts, withheld, impersonating } = loaderData;
  const { isGitLab, isNative } = useGitWeb();
  const repos = artifacts.filter(a => a.kind === 'repo');
  const teams = artifacts.filter(a => a.kind === 'team');
  // Content repo first, then assignment repos, then the template duplicates this
  // classroom's own import created, then every team.
  const artifactGroups = [
    {
      heading: 'Content repository',
      items: artifacts.filter(a => a.label === 'content repo'),
    },
    {
      heading: 'Assignment repositories',
      items: artifacts.filter(a => a.label === 'assignment repo'),
    },
    {
      heading: 'Imported template repositories',
      items: artifacts.filter(a => a.label === 'template repo'),
    },
    { heading: isGitLab ? 'Subgroups' : 'Teams', items: teams },
  ].filter(group => group.items.length > 0);
  const { fetcher, notify } = useGlobalFetcher();
  const { show, close, visible } = useDisclosure();
  const { class: classSlug } = useParams();
  const [deleteGitHub, setDeleteGitHub] = useState(false);
  const [removing, setRemoving] = useState(false);
  // Round-trip latch. The global fetcher is SHARED and self-resets to null data
  // right after it toasts a result, so "idle with no data" is ambiguous on its
  // own: it is the failure case only once this submission has been seen in
  // flight, and only once ('settled' — the reset round-trip would otherwise
  // re-enter the effect).
  const phaseRef = useRef<'idle' | 'inflight' | 'settled'>('idle');

  const onRemoveClassroom = () => {
    phaseRef.current = 'idle';
    setRemoving(true);
    notify(
      ActionTypes.REMOVE_CLASSROOM,
      deleteGitHub
        ? `Removing classroom and ${isGitLab ? 'Gitlab' : 'Github'} artifacts...`
        : 'Removing classroom...'
    );
    fetcher!.submit(
      { delete_github: deleteGitHub ? 'true' : 'false' },
      {
        method: 'delete',
        action: `?/removeClassroom`,
      }
    );
  };

  // SUCCESS no longer settles here. The action returns a redirect, which react-router
  // follows as a real navigation — immune to the shared fetcher's data lifecycle.
  // This effect now only covers the failure cases.
  //
  // Why success could never be read here: react-router puts the fetcher into
  // `loading` state ALREADY CARRYING the action result (getLoadingFetcher(submission,
  // actionResult.data)) before it goes idle. The global fetcher is shared, and its
  // provider matches on `data.success` at that `loading` commit, toasts, and
  // immediately self-resets (POST /reset-fetcher, which returns null). The payload
  // was therefore always gone by the time this effect saw `idle` — indistinguishable
  // from an abort, so the delete succeeded while the UI just sat there.
  //
  // The redirect cannot trip the abort branch below: react-router folds the fetcher's
  // return to idle into the SAME completeNavigation state update that swaps the
  // route (markFetchRedirectsDone), so this component unmounts in that commit and
  // never observes idle-with-no-data. No extra navigation guard is needed.
  const fetcherData = fetcher?.data as { error?: string } | undefined;
  useEffect(() => {
    if (!removing) return;
    if (phaseRef.current === 'settled') return;
    if (fetcher?.state !== 'idle') {
      phaseRef.current = 'inflight';
      return;
    }
    if (phaseRef.current !== 'inflight') return;
    phaseRef.current = 'settled';
    if (fetcherData?.error) {
      setRemoving(false);
      close();
    } else {
      // Settled with no error payload: either the action never returned (aborted or
      // timed out), or the error was consumed and reset by the global fetcher first
      // — it toasts the message either way. Un-stick the button but KEEP the modal
      // open: the delete's fate is unknown, so the user must decide whether to retry.
      setRemoving(false);
    }
  }, [removing, fetcher?.state, fetcherData, close]);

  return (
    <>
      <Modal
        title={`Remove ${classSlug} classroom`}
        open={visible}
        onOk={onRemoveClassroom}
        onCancel={() => close()}
        okText="Remove"
        okButtonProps={{ danger: true, loading: removing }}
        cancelButtonProps={{ disabled: removing }}
      >
        <p>
          Everything stored in Classmoji for this classroom will be permanently removed:{' '}
          {isGitLab ? 'projects' : 'repositories'}, assignments, quizzes, pages, slide decks,
          modules, student enrollments, grades, and settings. There is no undo.
        </p>
        {/* A git-less classroom has nothing on a git host to delete. */}
        {!isNative && (
          <div className="pt-3">
            <Checkbox
              checked={deleteGitHub}
              disabled={removing}
              onChange={e => setDeleteGitHub(e.target.checked)}
            >
              Also delete this classroom&rsquo;s {isGitLab ? 'Gitlab' : 'Github'} artifacts
              <div className="text-xs text-gray-500 dark:text-gray-400">
                {isGitLab ? (
                  <>
                    The class subgroup and everything in it (the content project, all student and
                    team projects, and the team subgroups), plus any template projects this
                    classroom&rsquo;s import created. Leave unchecked to keep everything on Gitlab.
                  </>
                ) : (
                  <>
                    The content repository, the classroom teams, all student assignment
                    repositories, and any template repositories this classroom&rsquo;s import
                    created. Leave unchecked to keep everything on Github.
                  </>
                )}
              </div>
            </Checkbox>
            {deleteGitHub && (
              <div className="mt-2 rounded-md border border-gray-200 bg-gray-50 p-3 text-xs dark:border-neutral-700 dark:bg-neutral-800">
                {artifacts.length === 0 ? (
                  <p className="text-gray-600 dark:text-gray-300">
                    Nothing to delete on {isGitLab ? 'Gitlab' : 'Github'} for this classroom.
                  </p>
                ) : (
                  <>
                    <p className="font-medium text-gray-700 dark:text-gray-200">
                      {isGitLab ? (
                        <>
                          Will delete {repos.length} repositor{repos.length === 1 ? 'y' : 'ies'} and{' '}
                          {teams.length} subgroup{teams.length === 1 ? '' : 's'}:
                        </>
                      ) : (
                        <>
                          Will delete {repos.length} repositor{repos.length === 1 ? 'y' : 'ies'} and{' '}
                          {teams.length} team{teams.length === 1 ? '' : 's'}:
                        </>
                      )}
                    </p>
                    {/* Student assignment repos can run to hundreds — keep the list scrollable. */}
                    <div className="mt-2 max-h-40 overflow-y-auto pr-1">
                      {artifactGroups.map(group => (
                        <div key={group.heading} className="mb-2 last:mb-0">
                          <div className="uppercase tracking-wide text-gray-400 dark:text-gray-500">
                            {group.heading}
                          </div>
                          <ul className="font-mono text-gray-700 dark:text-gray-200">
                            {group.items.map(artifact => (
                              <li key={`${artifact.kind}:${artifact.name}`} className="truncate">
                                {artifact.name}
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                    </div>
                  </>
                )}
                {withheld && (
                  <p className="mt-2 text-amber-600 dark:text-amber-400">
                    Content repo <span className="font-mono">{withheld.name}</span> is shared with
                    classroom <span className="font-mono">{withheld.sharedWithSlug}</span>, so{' '}
                    {isGitLab ? 'Gitlab' : 'Github'} cleanup is blocked — uncheck this option to
                    remove the classroom only.
                  </p>
                )}
              </div>
            )}
          </div>
        )}
        <p className="pt-3">Are you sure you want to proceed?</p>
      </Modal>
      <div>
        <p>Woah! I hope you know what you are doing.</p>
        <p className="pt-6 font-bold text-base">Remove Classroom </p>
        <p className="w-1/2 pb-4 pt-1">
          This action will remove the classroom and all its associated data. There is no going back.
        </p>
        {impersonating && (
          <p
            className="w-1/2 pb-4 text-sm text-gray-600 dark:text-gray-400"
            data-testid="classroom-remove-notice"
          >
            {CLASSROOM_REMOVE_IMPERSONATION_MESSAGE}
          </p>
        )}
        <Button type="primary" danger onClick={show} disabled={impersonating}>
          Remove
        </Button>
      </div>
    </>
  );
};

export const action = async ({ request, params }: Route.ActionArgs) => {
  const classSlug = params.class!;

  const { classroom, membership, userId } = await requireClassroomAdmin(request, classSlug, {
    resourceType: 'SETTINGS',
    action: 'delete_classroom',
  });
  await recordMutationRefusal(
    request,
    { userId, classroom, role: membership?.role },
    'web:admin.settings.danger-zone'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  // namedAction consumes the request body for the action name lookup only when
  // using search-param naming (?/removeClassroom) — the form data stays readable.
  const formData = await request.clone().formData();
  // A git-less classroom has no git host: there is never a cleanup to run.
  const deleteGitHub = formData.get('delete_github') === 'true' && !isNativeClassroom(classroom);

  // The REQUESTER's GitHub token drives the cleanup (user-to-server: GitHub
  // enforces the human's own permissions per call). Never the app token.
  const authData = await getAuthSession(request);

  // While viewing as another user, the session and its GitHub token are that
  // user's. Removal cannot be undone, so none of it runs: neither the GitHub
  // cleanup with their token nor the classroom removal itself.
  if (isImpersonatingSession(authData)) {
    return {
      action: ActionTypes.REMOVE_CLASSROOM,
      error: deleteGitHub
        ? GITHUB_CLEANUP_IMPERSONATION_MESSAGE
        : CLASSROOM_REMOVE_IMPERSONATION_MESSAGE,
    };
  }

  return namedAction(request, {
    async removeClassroom() {
      return removeClassroomHandler(
        classroom,
        classSlug,
        deleteGitHub,
        deleteGitHub ? (authData?.token ?? null) : null,
        classroom.git_organization?.provider === 'GITLAB',
        userId
      );
    },
  });
};

const removeClassroomHandler = async (
  classroom: { id: string },
  classSlug: string,
  deleteGitHub: boolean,
  userToken: string | null,
  isGitLab: boolean,
  requesterUserId: string
) => {
  const platform = isGitLab ? 'Gitlab' : 'Github';
  // GitHub cleanup MUST precede the DB delete: the cascade destroys the rows
  // that name the artifacts (content repo, team slugs, git repo names).
  // A FAILED cleanup therefore ABORTS the delete — deleting anyway would strand
  // the surviving GitHub artifacts with nothing left in Classmoji naming them,
  // leaving manual cleanup as the only recourse. The user can fix permissions
  // and retry, or opt out of the GitHub cleanup entirely.
  let cleanupNote = '';
  if (deleteGitHub) {
    const retryHint = `Fix the ${platform} permissions and try again, or uncheck the ${platform} option to remove the classroom only.`;
    let summary;
    try {
      // Gitlab: the requester's own Gitlab connection, likewise.
      summary = await ClassmojiService.classroom.deleteGitHubArtifacts(
        classroom.id,
        userToken ?? '',
        { requesterUserId }
      );
    } catch (error: unknown) {
      console.error('GitHub cleanup failed on classroom delete:', error);
      return {
        action: ActionTypes.REMOVE_CLASSROOM,
        error: `Classroom NOT deleted: ${platform} cleanup failed (see server logs). ${retryHint}`,
      };
    }

    const bits: string[] = [];
    const repoWord = 'repo';
    const teamWord = isGitLab ? 'subgroup' : 'team';
    if (summary.deleted_repos > 0)
      bits.push(`${summary.deleted_repos} ${repoWord}${summary.deleted_repos === 1 ? '' : 's'}`);
    if (summary.deleted_teams > 0)
      bits.push(`${summary.deleted_teams} ${teamWord}${summary.deleted_teams === 1 ? '' : 's'}`);
    const deletedNote = bits.length > 0 ? ` ${platform}: deleted ${bits.join(', ')}.` : '';

    if (summary.failures.length > 0) {
      console.error('GitHub cleanup failures on classroom delete:', summary.failures);
      const failedNote = `${summary.failures.length} ${platform} item${
        summary.failures.length === 1 ? '' : 's'
      } could not be deleted (see server logs).`;
      const progressNote =
        bits.length > 0
          ? ` Deleted before the failure: ${bits.join(', ')}.`
          : ` Nothing was deleted on ${platform}.`;
      return {
        action: ActionTypes.REMOVE_CLASSROOM,
        error: `Classroom NOT deleted: ${failedNote}${progressNote} ${retryHint}`,
      };
    }

    // `skipped` is already-gone / not-visible — never a reason to abort.
    cleanupNote = deletedNote;
    if (summary.skipped > 0) {
      cleanupNote += ` ${summary.skipped} item${
        summary.skipped === 1 ? ' was' : 's were'
      } already gone or not visible to your ${platform} account.`;
    }
  }

  // The GitHub installation is never touched — multiple classrooms share it.
  // `deleteById` removes the classroom's stored media first and refuses to
  // delete the classroom when that fails: with the rows gone nothing would name
  // the files any more. Same answer as a failed GitHub cleanup — nothing
  // deleted from the classroom, try again. The delete cascades the classroom's
  // audit rows with it; `deleteById` records the deletion itself, with the
  // requester as its actor, in the platform audit log, in the same
  // transaction: if that row cannot be written, nothing is deleted.
  try {
    await ClassmojiService.classroom.deleteById(classroom.id, { actorId: requesterUserId });
  } catch (error: unknown) {
    console.error('Classroom delete failed:', error);
    return {
      action: ActionTypes.REMOVE_CLASSROOM,
      error: `Classroom NOT deleted: removing it failed (see server logs). Try again.${cleanupNote}`,
    };
  }

  // Success REDIRECTS instead of returning a payload. Returned data was unreadable
  // by the caller: the shared global fetcher consumes `data` the moment the fetcher
  // enters `loading` and self-resets to null, so the deleting route only ever saw an
  // empty `idle`. A redirect is a real navigation and carries the confirmation in the
  // URL — /select-organization toasts it on arrival. See the effect comment above.
  const search = new URLSearchParams({ removed: classSlug });
  const trimmedNote = cleanupNote.trim();
  if (trimmedNote) search.set('cleanup', trimmedNote);
  return redirect(`/select-organization?${search.toString()}`);
};

export default DangerZone;
