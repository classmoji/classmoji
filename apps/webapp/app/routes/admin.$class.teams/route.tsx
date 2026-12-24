import { Outlet, useNavigate } from 'react-router';
import { Checkbox, Modal } from 'antd';
import { useDeferredValue, useMemo, useState } from 'react';

import { ButtonNew, SearchInput, PageTitle } from '~/components';
import TeamsTagTable from '~/components/features/teams/TeamsTagTable';
import { Panel } from '@classmoji/ui-components';
import { ClassmojiService, TeamServiceError } from '@classmoji/services';
import { useGlobalFetcher } from '~/hooks';
import { useGitWeb } from '~/hooks/useGitWeb';
import useStore from '~/store';
import { studentsWithoutGit } from '@classmoji/utils';
import { ActionTypes } from '~/constants';
import { requireClassroomAdmin, assertClassroomMutationAllowed } from '~/utils/routeAuth.server';
import { auditActor } from '~/utils/auditActor.server';
import { recordView } from '~/utils/viewAudit.server';
import type { Route } from './+types/route';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';
import { isGitLabClassroom } from '~/utils/gitlabGuard.server';
import { teamProviderDeleteNote } from '~/utils/gitWeb';

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const classSlug = params.class!;

  const gate = await requireClassroomAdmin(request, classSlug, {
    resourceType: 'TEAMS',
    action: 'view_teams',
  });
  const { classroom } = gate;

  const teams = await ClassmojiService.team.findByClassroomId(classroom.id);
  // Every team and its members (the MCP's list_teams row, TEAMS).
  await recordView(request, gate, {
    resourceType: 'TEAMS',
    tool: 'web:teams.view',
    data: { count: teams.length },
  });
  return { teams };
};

const AdminTeams = ({ loaderData }: Route.ComponentProps) => {
  const navigate = useNavigate();
  const web = useGitWeb();
  // Where students need no git account, a team is a Classmoji row only.
  const localOnly = useStore(state => studentsWithoutGit(state.classroom));
  const { teams } = loaderData;
  const { fetcher, notify } = useGlobalFetcher();
  const [query, setQuery] = useState('');

  // Deleting a team is a Classmoji change first: the GitHub team and the
  // students' repositories stay unless the instructor ticks the box.
  const [pendingDelete, setPendingDelete] = useState<{ slug: string; name: string } | null>(null);
  const [deleteOnGitHub, setDeleteOnGitHub] = useState(false);

  const onDeleteTeam = (team: { slug: string; name: string }) => {
    setDeleteOnGitHub(false);
    setPendingDelete(team);
  };

  const confirmDeleteTeam = () => {
    if (!pendingDelete) return;
    notify(ActionTypes.DELETE_TEAM, 'Deleting team...');
    fetcher!.submit(
      { team: pendingDelete, deleteOnGitHub },
      { method: 'post', encType: 'application/json', action: '?/action' }
    );
    setPendingDelete(null);
  };

  // The box shows each keystroke at once; the table follows the deferred text.
  // Both the filter and the table's "searching" read that one value, so the
  // cap is never lifted for an unfiltered list.
  const deferredQuery = useDeferredValue(query);
  const filteredTeams = useMemo(() => {
    const needle = deferredQuery.toLowerCase();
    return teams.filter((t: { name: string }) => t.name.toLowerCase().includes(needle));
  }, [teams, deferredQuery]);

  return (
    <div className="min-h-full relative">
      <Outlet />
      <Modal
        open={pendingDelete !== null}
        title={`Delete ${pendingDelete?.name ?? 'team'}?`}
        okText="Delete"
        okButtonProps={{ danger: true }}
        onOk={confirmDeleteTeam}
        onCancel={() => setPendingDelete(null)}
      >
        {localOnly ? (
          // Students need no git account here: the team is only ever a Classmoji row.
          <p className="text-sm text-ink-2">
            Deletes the team and its memberships from Classmoji, with its file upload submissions,
            their grades and comments.
          </p>
        ) : (
          <>
            <p className="text-sm text-ink-2">
              Deletes the team from Classmoji, with its memberships and its {web.terms.repo} records
              (submissions, grades and analytics) and its file upload submissions, their grades and
              comments. The {web.label} {web.isGitLab ? 'subgroup' : 'team'} and the{' '}
              {web.terms.repos} stay in the {web.terms.org} unless you choose otherwise.
            </p>
            <Checkbox
              className="mt-3"
              checked={deleteOnGitHub}
              onChange={e => setDeleteOnGitHub(e.target.checked)}
            >
              Also delete the {web.label} {web.isGitLab ? 'subgroup' : 'team'} and its{' '}
              {web.terms.repos}
            </Checkbox>
          </>
        )}
      </Modal>
      <div className="flex items-center justify-between gap-3 mt-2 mb-4">
        <PageTitle className="shrink-0">Teams</PageTitle>

        <div className="flex gap-3 min-w-0">
          <SearchInput
            query={query}
            setQuery={setQuery}
            placeholder="Search teams by name..."
            className="min-w-0 flex-1 sm:flex-initial sm:w-64"
          />

          <span className="inline-flex shrink-0">
            <ButtonNew action={() => navigate('../teams/new', { relative: 'path' })}>
              New team
            </ButtonNew>
          </span>
        </div>
      </div>

      <Panel className="p-5 sm:p-6 min-h-[calc(100vh-10rem)]">
        <TeamsTagTable
          teams={filteredTeams}
          query={deferredQuery}
          onView={team => navigate(`./${team.slug}/edit`)}
          onDelete={onDeleteTeam}
          emptyText={
            deferredQuery ? (
              <div className="text-center py-12 text-ink-3">
                <div className="font-medium">
                  No teams found matching &quot;{deferredQuery}&quot;
                </div>
                <div className="text-sm">Try adjusting your search terms.</div>
              </div>
            ) : (
              <div className="text-center py-12 text-ink-3">
                <div className="font-medium">No teams created yet</div>
                <div className="text-sm">Create your first team to get started.</div>
              </div>
            )
          }
        />
      </Panel>
    </div>
  );
};

const DELETE_ERRORS: Partial<Record<TeamServiceError['code'], string>> = {
  team_not_found: 'That team no longer exists in this classroom.',
  no_org_configured: 'No Github organization or Gitlab group configured',
};

export const action = async ({ params, request }: Route.ActionArgs) => {
  const classSlug = params.class!;

  const gate = await requireClassroomAdmin(request, classSlug, {
    resourceType: 'TEAMS',
    action: 'manage_teams',
  });
  const { classroom, membership } = gate;
  await recordMutationRefusal(
    request,
    { userId: gate.userId, classroom, role: membership?.role },
    'web:admin.teams'
  );
  assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });

  const data = await request.json();
  const { team, deleteOnGitHub } = data;

  let result;
  try {
    // The team service records the delete (TEAMS / DELETE).
    result = await ClassmojiService.teamAdmin.deleteTeam({
      classroomId: classroom.id,
      slugOrId: team.id ?? team.slug,
      deleteOnProvider: deleteOnGitHub === true,
      actor: await auditActor(request, gate, 'web:teams.delete'),
    });
  } catch (error: unknown) {
    if (error instanceof TeamServiceError) {
      return {
        error: DELETE_ERRORS[error.code] ?? 'Could not delete this team.',
        action: ActionTypes.DELETE_TEAM,
      };
    }
    throw error;
  }

  // What the delete did on the provider, as the MCP answers it: a note that
  // stays on screen.
  const info =
    deleteOnGitHub === true
      ? teamProviderDeleteNote(result, isGitLabClassroom(classroom))
      : undefined;
  return {
    success: 'Team deleted successfully',
    ...(info ? { info } : {}),
    action: ActionTypes.DELETE_TEAM,
  };
};

export default AdminTeams;
