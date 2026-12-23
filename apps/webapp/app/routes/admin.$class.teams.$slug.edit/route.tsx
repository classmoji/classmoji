import { useNavigate, useParams } from 'react-router';
import _ from 'lodash';
import { useEffect, useRef, useState } from 'react';

import { Card, Button, Drawer, Input, Modal, Table, Select } from 'antd';
import { Pill } from '@classmoji/ui-components';

import { useRouteDrawer, useGlobalFetcher } from '~/hooks';
import { ClassmojiService } from '@classmoji/services';
import { memberPathKey, studentsWithoutGit } from '@classmoji/utils';
import { UserThumbnailView, TableActionButtons } from '~/components';
import { action } from './action';
import { ActionTypes } from '~/constants';
import { requireClassroomAdmin } from '~/utils/routeAuth.server';
import { recordView } from '~/utils/viewAudit.server';
import type { Route } from './+types/route';

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const classSlug = params.class!;
  const slug = params.slug!;

  const gate = await requireClassroomAdmin(request, classSlug, {
    resourceType: 'TEAMS',
    action: 'view_team_edit',
  });
  const { classroom } = gate;

  const students = await ClassmojiService.classroomMembership.findUsersByRole(
    classroom.id,
    'STUDENT',
    {
      // Not the class creator's test student ("Student view").
      is_test_student: false,
    }
  );
  // Keyed the way the team service names a member: the git username, else
  // (a student with no git account) the user id.
  const studentsObjects = _.keyBy(students, memberPathKey);

  const team = await ClassmojiService.team.findBySlugAndClassroomId(slug, classroom.id);
  // The lookup is classroom-scoped, so a slug that resolves to nothing is a
  // 404, not a crash on a non-null assertion.
  if (!team) throw new Response(null, { status: 404 });

  const teamMembers = team.memberships.map(({ user }) => user);
  const tags = await ClassmojiService.organizationTag.findByClassroomId(classroom.id);
  const teamWithRepos = await ClassmojiService.team.findByIdWithRepositories(team.id);
  const repositoryCount = teamWithRepos?.git_repos.length ?? 0;
  // Github teams, Gitlab team subgroups and Classmoji-only teams can all be
  // renamed (teamAdmin.renameTeam).
  const provider = classroom.git_organization?.provider;
  // Where students need no git account, a team is a Classmoji row only.
  const localOnly = studentsWithoutGit(classroom);
  const canRenameTeam = provider === 'GITHUB' || provider === 'GITLAB';
  const isGitLab = provider === 'GITLAB';

  // One team's members, and the roster to add from.
  await recordView(request, gate, {
    resourceType: 'TEAMS',
    resourceId: team.id,
    tool: 'web:team.view',
  });

  return {
    team,
    students: studentsObjects,
    teamMembers,
    tags,
    repositoryCount,
    canRenameTeam,
    isGitLab,
    localOnly,
  };
};

const AdminSingleTeamView = ({ loaderData }: Route.ComponentProps) => {
  const { students, teamMembers, tags, team, repositoryCount, canRenameTeam, isGitLab, localOnly } =
    loaderData;
  const host = isGitLab ? 'Gitlab' : 'Github';
  const repoWord = (n: number) => `repositor${n === 1 ? 'y' : 'ies'}`;
  const [membersToAdd, setMembersToAdd] = useState<string[]>([]);
  const [tagsToAdd, setTagsToAdd] = useState<string[]>([]);
  const [renameValue, setRenameValue] = useState(team.name);
  const [renameConfirmOpen, setRenameConfirmOpen] = useState(false);
  const [renameFailures, setRenameFailures] = useState<{ name: string; error: string }[]>([]);
  const renameSubmitted = useRef(false);
  const { opened: _opened, close, open } = useRouteDrawer({});
  const params = useParams();
  const { slug, class: classSlug } = params;
  const navigate = useNavigate();
  const { fetcher, notify } = useGlobalFetcher();

  useEffect(() => {
    if (!renameSubmitted.current) return;
    const data = fetcher?.data as
      | {
          action?: string;
          newSlug?: string;
          failed?: { name: string; error: string }[];
        }
      | undefined;
    if (data?.action === ActionTypes.RENAME_TEAM && data.newSlug) {
      renameSubmitted.current = false;
      const failures = data.failed ?? [];
      if (failures.length > 0) {
        setRenameFailures(failures);
      }
      navigate(`/admin/${classSlug}/teams/${data.newSlug}/edit`, {
        replace: true,
      });
    }
  }, [fetcher?.data, classSlug, navigate]);

  const trimmedRenameValue = renameValue.trim();
  const renameDisabled = !trimmedRenameValue || trimmedRenameValue === team.name;

  const onRenameSubmit = () => {
    if (renameDisabled) return;
    setRenameConfirmOpen(true);
  };

  const onRenameConfirm = () => {
    notify(ActionTypes.RENAME_TEAM, 'Renaming team...');
    renameSubmitted.current = true;
    fetcher!.submit(
      { newName: trimmedRenameValue },
      {
        method: 'post',
        encType: 'application/json',
        action: '?/renameTeam',
      }
    );
    setRenameConfirmOpen(false);
  };

  const onAddStudents = () => {
    notify(ActionTypes.ADD_TEAM_MEMBER, 'Adding student(s) to team...');

    fetcher!.submit(
      { members: membersToAdd },
      {
        method: 'post',
        encType: 'application/json',
        action: '?/addMembersToTeam',
      }
    );
    setMembersToAdd([]);
  };

  const onRemoveStudent = (login: string) => {
    notify(ActionTypes.REMOVE_TEAM_MEMBER, 'Removing user from team...');

    fetcher!.submit(
      { login },
      {
        method: 'post',
        encType: 'application/json',
        action: '?/removeMemberFromTeam',
      }
    );
  };

  const onAddTags = () => {
    notify(ActionTypes.ADD_TEAM_TAG, 'Adding tag(s) to team...');

    // The team is identified by the URL slug the action already reads; sending
    // a teamId from the client would just be a second, untrusted source.
    fetcher!.submit(
      { tags: tagsToAdd },
      { method: 'post', encType: 'application/json', action: '?/addTeamTags' }
    );

    setTagsToAdd([]);
  };

  const onRemoveTag = (id: string) => {
    notify(ActionTypes.REMOVE_TEAM_TAG, 'Removing tag from team...');

    fetcher!.submit(
      { id: id },
      {
        method: 'post',
        encType: 'application/json',
        action: '?/removeTeamTag',
      }
    );
  };

  const tagColumns = [
    {
      title: 'Name',
      dataIndex: ['tag', 'name'],
      key: 'name',
      width: 200,

      render: (name: string) => <Pill hue="indigo">#{name}</Pill>,
    },
    {
      title: 'Actions',
      render: (tag: { id: string }) => {
        return (
          <TableActionButtons
            onDelete={() => onRemoveTag(tag.id)}
            deleteLabel="Remove"
            deleteConfirmTitle="Remove tag"
            deleteConfirmDescription="Remove this tag from the team? The tag itself is kept."
          />
        );
      },
    },
  ];

  const studentColumns = [
    {
      title: 'Student',
      dataIndex: 'name',
      width: 220,
      key: 'name',
      render: (
        _: unknown,
        student: {
          name: string | null;
          login: string | null;
          [key: string]: unknown;
        }
      ) => {
        return <UserThumbnailView user={student} />;
      },
    },
    {
      title: 'Actions',

      render: (_: unknown, student: { id: string; login: string | null }) => {
        return (
          <TableActionButtons
            onDelete={() => onRemoveStudent(memberPathKey(student))}
            deleteLabel="Remove"
            deleteConfirmTitle="Remove student"
            deleteConfirmDescription="Are you sure you want to remove this student from the team?"
          />
        );
      },
    },
  ];

  return (
    <Drawer onClose={close} title={`@${slug}`} open={Boolean(open)} size="50%">
      {canRenameTeam && (
        <>
          <p className="pb-2 font-semibold text-base">Rename team</p>

          <Card className="mb-8">
            <div className="flex items-center gap-4">
              <Input
                value={renameValue}
                onChange={e => setRenameValue(e.target.value)}
                placeholder="Team name"
              />
              <Button onClick={onRenameSubmit} disabled={renameDisabled}>
                Rename
              </Button>
            </div>
            <p className="mt-2 text-xs text-ink-3">
              {localOnly
                ? 'Renames the team in Classmoji.'
                : `Renames the team on ${host} and every linked repository (${repositoryCount} ${repoWord(repositoryCount)}). Local clones need to update their git remote.`}
            </p>
          </Card>
        </>
      )}

      {renameFailures.length > 0 && (
        <Card
          className="mb-8 border-red-300 dark:border-red-700"
          title={
            <span className="text-red-700 dark:text-red-400">
              {renameFailures.length} repo
              {renameFailures.length === 1 ? '' : 's'} failed to rename
            </span>
          }
          extra={
            <Button size="small" onClick={() => setRenameFailures([])}>
              Dismiss
            </Button>
          }
        >
          <p className="mb-2 text-xs text-ink-3">
            The team was renamed but these {isGitLab ? 'projects' : 'repositories'} still have the
            old suffix on {host}. Rename them manually or retry by renaming the team again.
          </p>
          <ul className="text-sm">
            {renameFailures.map(f => (
              <li key={f.name} className="mb-1">
                <strong>{f.name}</strong>
                <span className="ml-2 text-ink-3">— {f.error}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Modal
        open={renameConfirmOpen}
        title="Rename this team?"
        okText="Rename"
        onOk={onRenameConfirm}
        onCancel={() => setRenameConfirmOpen(false)}
      >
        {localOnly ? (
          <p>The team keeps its members and tags under the new name.</p>
        ) : (
          <p>
            This will rename the team on {host} and update{' '}
            <strong>
              {repositoryCount} {repoWord(repositoryCount)}
            </strong>
            . Team members and anyone with local clones will need to update their git remote URLs.
          </p>
        )}
      </Modal>

      <p className="pb-2 font-semibold text-base">Tags</p>

      <Card className="mb-8 ">
        <div className="flex items-center gap-4">
          <Select
            className="w-full mt-2"
            mode="multiple"
            value={tagsToAdd}
            onChange={setTagsToAdd}
            options={tags
              .filter(tag => {
                return !team.tags.map(t => t.tag_id).includes(tag.id);
              })
              .map(tag => {
                return { label: tag.name, value: tag.id };
              })}
          />

          <Button onClick={onAddTags}>Add</Button>
        </div>

        <Table<(typeof team.tags)[number]>
          columns={tagColumns}
          dataSource={team.tags}
          rowHoverable={false}
          size="small"
          className="mt-4"
          scroll={{ x: 'max-content' }}
        />
      </Card>

      <p className="pb-2 font-semibold text-base">Add team members</p>

      <Card>
        <div className="flex w-full items-end gap-4">
          <div className="w-full">
            <Select
              mode="multiple"
              className="w-full mt-2"
              placeholder="Search by student name"
              value={membersToAdd}
              onChange={setMembersToAdd}
              showSearch={{
                filterOption: (input, option) => {
                  const allMembers = membersToAdd.concat(teamMembers.map(memberPathKey));
                  return (
                    (option!.label as string).toLowerCase().includes(input.toLowerCase()) &&
                    allMembers.includes(option!.value as string) == false
                  );
                },
                filterSort: (a, b) => (a.label as string).localeCompare(b.label as string),
              }}
              options={Object.values(students)
                .map(student => {
                  return {
                    label: student!.name ?? '',
                    value: memberPathKey(student!),
                  };
                })
                .filter(option => !teamMembers.map(memberPathKey).includes(option.value))}
            />
          </div>
          <Button className="w-[10%]" onClick={onAddStudents}>
            Add
          </Button>
        </div>
        <Table
          columns={studentColumns}
          dataSource={teamMembers}
          className="mt-8"
          rowHoverable={false}
          size="small"
          scroll={{ x: 'max-content' }}
        />
      </Card>
    </Drawer>
  );
};

export { action };

export default AdminSingleTeamView;
