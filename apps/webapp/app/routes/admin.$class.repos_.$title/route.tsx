import { Button, Tooltip, Select } from 'antd';
import { IconFolder, IconRobot, IconEyeOff, IconWorld, IconLoader2 } from '@tabler/icons-react';
import { useParams, useNavigate, useLocation, Outlet } from 'react-router';
import { useState } from 'react';
import { Panel, Pill } from '@classmoji/ui-components';
import { useRepositoryActions } from '~/components/features/repositories/useRepositoryActions';
import { BackButton } from '~/components';

import { useGlobalFetcher } from '~/hooks';
import { useGitWeb } from '~/hooks/useGitWeb';
import Menu from './Menu';
import { action } from './action';
import { adminLoader } from './loader.server';
import SubmissionsTable, { type SubmissionsRepo } from './SubmissionsTable';
import AssignmentsCard from './AssignmentsCard';
import AssignmentFormModal from '~/components/features/assignments/AssignmentFormModal';
import type { AssignmentRowData } from '~/components/features/assignments/AssignmentsTable';
import {
  pendingGradeRelease,
  type GradeReleaseChange,
} from '~/components/features/grading/GradesReleasedControl';
import LinkedPages from './LinkedPages';
import type { Route } from './+types/route';

const SingleRepository = ({ loaderData }: Route.ComponentProps) => {
  const {
    repository,
    repos,
    contributors,
    assignments,
    assistants,
    emojiMappings,
    latePenaltyPointsPerHour,
    canWriteFeedback,
    classroom,
    linkedPages,
    autogradingTestCount,
    studentCount,
    modules,
    repositories,
    candidates,
    boundFormIds,
  } = loaderData;
  const { fetcher, notify } = useGlobalFetcher();
  const { class: classSlug } = useParams();
  const navigate = useNavigate();
  const web = useGitWeb();
  const { terms } = web;
  const location = useLocation();
  const [editing, setEditing] = useState<AssignmentRowData | null>(null);
  // The assistant section serves this same page read-only. /admin is OWNER-gated
  // in the loader, so being under it is the permission.
  const canEdit = location.pathname.split('/')[1] === 'admin';
  const rolePrefix = canEdit ? 'admin' : location.pathname.split('/')[1];
  // Publish and unpublish are the Repositories list's own: same action, same
  // confirmation, same audit rows. Publishing provisions the student repos in
  // the background, so `pending` covers the job, not just the request.
  const { confirmPublish, confirmUnpublish, pending } = useRepositoryActions(
    `/admin/${classSlug}/repos`
  );

  const gitOrgLogin = classroom.git_organization?.login;
  const rows = repos as unknown as SubmissionsRepo[];
  const assignmentRows = assignments as unknown as AssignmentRowData[];

  // Submitted per assignment, from the student repos' rows.
  const submittedById: Record<string, number> = {};
  for (const repo of rows) {
    for (const ra of repo.assignments ?? []) {
      if (ra.status === 'CLOSED')
        submittedById[ra.assignment_id] = (submittedById[ra.assignment_id] ?? 0) + 1;
    }
  }

  // Scope the loading state to the autograde request (the fetcher is shared).
  const isAutograding =
    fetcher!.state !== 'idle' && (fetcher!.formAction ?? '').includes('/autograde');

  const handleAutograde = () => {
    notify('AUTOGRADE_GIT_REPO_ASSIGNMENT', 'Provisioning autograding…');
    fetcher!.submit(
      { repositoryId: repository!.id, classroomSlug: classSlug! },
      {
        action: `/api/gitRepoAssignment/${classSlug}?/autograde`,
        method: 'post',
        encType: 'application/json',
      }
    );
  };

  const handleGradeRelease = (
    assignmentId: string,
    { released, emailStudents }: GradeReleaseChange
  ) => {
    fetcher!.submit(
      { assignment_id: assignmentId, grades_released: released, email_students: emailStudents },
      {
        action: `/api/gitRepoAssignment/${classSlug}?/updateGradeRelease`,
        method: 'post',
        encType: 'application/json',
      }
    );
  };

  const isIndividual = repository!.type === 'INDIVIDUAL';

  return (
    <div className="min-h-full relative">
      {/* Header */}
      <div className="flex items-center justify-between mt-2 mb-3 gap-3 flex-wrap">
        <div className="flex items-center gap-2 text-ink-2">
          <BackButton
            onClick={() => navigate(`/${rolePrefix}/${classSlug}/repos`)}
            label={`Back to ${terms.repos}`}
          />
          <IconFolder size={18} className="text-gray-400" />
          <button
            type="button"
            onClick={() => navigate(`/${rolePrefix}/${classSlug}/repos`)}
            className="hover:text-ink-1"
          >
            {terms.Repos}
          </button>
          <span className="text-ink-3">/</span>
          <span className="font-semibold text-ink-1">{repository!.title}</span>
          <Pill hue={repository!.is_published ? 'mint' : 'honey'} className="ml-1">
            {repository!.is_published ? 'Published' : 'Draft'}
          </Pill>
        </div>

        {canEdit && (
          <div className="flex items-center gap-2">
            {
              <Tooltip
                title={
                  autogradingTestCount
                    ? 'Push the autograding workflow to student repos'
                    : 'Add autograding tests to this repository first'
                }
              >
                <Button
                  icon={<IconRobot size={16} />}
                  disabled={!autogradingTestCount}
                  loading={isAutograding}
                  onClick={handleAutograde}
                >
                  {isAutograding ? 'Provisioning…' : 'Autograde'}
                </Button>
              </Tooltip>
            }
            <Menu
              repository={repository as Parameters<typeof Menu>[0]['repository']}
              assistants={assistants as Parameters<typeof Menu>[0]['assistants']}
            />
          </div>
        )}
      </div>

      {/* Meta line */}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1 mb-4 text-sm text-ink-3">
        <span>
          Template <span className="text-ink-1 font-medium">{repository!.template}</span>
        </span>
        <span>
          Type{' '}
          <span className="text-ink-1 font-medium">{isIndividual ? 'Individual' : 'Group'}</span>
        </span>
        <span>
          {isIndividual ? 'Student' : 'Team'} {web.isGitLab ? terms.repos : 'repos'}{' '}
          <span className="text-ink-1 font-medium">
            {rows.length}
            {isIndividual ? ` of ${studentCount}` : ''}
          </span>
        </span>
        {canEdit && (
          <span className="inline-flex items-center gap-2">
            Status
            {pending?.id === repository!.id ? (
              <span className="inline-flex items-center gap-1.5 text-ink-3">
                <IconLoader2 size={14} className="animate-spin" />
                {pending.label}
              </span>
            ) : (
              <Select
                value={repository!.is_published ? 'published' : 'draft'}
                size="small"
                aria-label={`${terms.Repo} status`}
                style={{ width: 120 }}
                // Controlled: the value changes only once the action has landed,
                // so cancelling the confirmation leaves it where it was.
                onChange={value =>
                  value === 'published'
                    ? confirmPublish(repository!.id)
                    : confirmUnpublish(repository!.id)
                }
                options={[
                  {
                    value: 'draft',
                    label: (
                      <span className="flex items-center gap-1">
                        <IconEyeOff size={14} /> Draft
                      </span>
                    ),
                  },
                  {
                    value: 'published',
                    label: (
                      <span className="flex items-center gap-1">
                        <IconWorld size={14} /> Published
                      </span>
                    ),
                  },
                ]}
              />
            )}
          </span>
        )}
      </div>

      <div className="flex flex-col gap-4">
        {assignmentRows.length === 0 && (
          <div className="rounded-xl border border-[#F4D8C5] dark:border-amber-800/40 bg-[#FEF3EC] dark:bg-amber-900/20 px-4 py-3 text-sm text-[#8a5b3a] dark:text-amber-200">
            No assignment submits through this {terms.repo} yet, so pushes to it are recorded but
            count as nothing. Add a REPO assignment pointing at it to start collecting submissions.
          </div>
        )}

        <AssignmentsCard
          assignments={assignmentRows}
          submittedById={submittedById}
          totalRepos={rows.length}
          onEdit={setEditing}
          onToggleGradesReleased={handleGradeRelease}
          pendingRelease={pendingGradeRelease(fetcher)}
          canEdit={canEdit}
        />

        <Panel className="p-2 sm:p-3">
          <SubmissionsTable
            repositoryType={repository!.type}
            assignments={assignmentRows}
            repos={rows}
            assistants={assistants as Parameters<typeof SubmissionsTable>[0]['assistants']}
            canEdit={canEdit}
            emojiMappings={emojiMappings as Record<string, unknown>}
            latePenaltyPointsPerHour={latePenaltyPointsPerHour}
            canWriteFeedback={canWriteFeedback}
            org={gitOrgLogin ?? ''}
            contributors={contributors}
          />
        </Panel>
      </div>

      <LinkedPages classSlug={classSlug} pages={linkedPages} />

      <AssignmentFormModal
        open={editing !== null}
        onClose={() => setEditing(null)}
        classSlug={classSlug!}
        modules={modules}
        repositories={repositories}
        forms={candidates.forms}
        pages={candidates.pages}
        slides={candidates.slides}
        boundFormIds={new Set(boundFormIds)}
        assignment={editing}
      />

      <Outlet />
    </div>
  );
};

export const loader = adminLoader;

export { action };
export default SingleRepository;
