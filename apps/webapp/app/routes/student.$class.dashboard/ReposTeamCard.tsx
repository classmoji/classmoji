import { useState } from 'react';
import { Link } from 'react-router';
import { IconBrandGithub, IconEye } from '@tabler/icons-react';
import { FolderTabBar, type FolderTabDef } from '~/components/ui/FolderTabs';
import RowActionAnchor from '~/components/ui/buttons/RowActionAnchor';
import AvatarStack from '~/components/ui/display/AvatarStack';
import { GitlabLogo } from '~/components/ui/display/GitlabLogo';
import { useGitWeb } from '~/hooks/useGitWeb';
import { Eyebrow, PanelShell, fromNow, rowActionLinkClass } from './dashboardPanels';

export interface TeamMemberLite {
  id: string;
  name: string | null;
  login: string | null;
  image: string | null;
}

export interface TeamSummary {
  moduleTitle: string;
  moduleSlug: string | null;
  teamName: string;
  members: TeamMemberLite[];
}

export interface SelfFormedNeedsTeam {
  moduleTitle: string;
  moduleSlug: string | null;
}

/** One of the student's own repositories, assignment or self-formed team. */
export interface DashboardRepoRow {
  id: string;
  title: string;
  url: string | null;
  lastPushAt: string | null;
  /** Set only for a self-formed repository the student hasn't joined a team for yet. */
  joinHref: string | null;
}

interface ReposTeamCardProps {
  repositories: DashboardRepoRow[];
  teams: TeamSummary[];
  needsTeamRows: SelfFormedNeedsTeam[];
  classSlug: string;
}

type TabKey = 'repos' | 'team';

const TAB_ORDER: FolderTabDef<TabKey>[] = [
  { key: 'repos', label: 'Repos' },
  { key: 'team', label: 'Team' },
];

const ReposPanel = ({ repositories }: { repositories: DashboardRepoRow[] }) => {
  const web = useGitWeb();
  const subtitle = `Your assignment and team ${web.terms.repos}`;
  if (repositories.length === 0) {
    return (
      <PanelShell title="Your repos" subtitle={subtitle}>
        <div className="h-full flex flex-col items-center justify-center text-center">
          <p className="text-sm text-ink-3">No repositories yet</p>
        </div>
      </PanelShell>
    );
  }
  return (
    <PanelShell title="Your repos" subtitle={subtitle}>
      <Eyebrow>REPOSITORIES</Eyebrow>
      <ul className="flex flex-col">
        {repositories.slice(0, 5).map(repo => (
          <li
            key={repo.id}
            className="flex items-center gap-3 py-2.5 border-b border-line/60 last:border-0"
          >
            <div className="flex-1 min-w-0">
              <div className="text-sm font-medium text-ink-0 truncate">{repo.title}</div>
              {repo.lastPushAt && (
                <div className="text-xs text-ink-3">Last push {fromNow(repo.lastPushAt)}</div>
              )}
            </div>
            {repo.joinHref ? (
              <Link to={repo.joinHref} className="btn btn-sm">
                Join team
              </Link>
            ) : repo.url ? (
              <RowActionAnchor
                href={repo.url}
                icon={web.isGitLab ? <GitlabLogo size={17} /> : <IconBrandGithub size={17} />}
                newTab
              >
                Go to repo
              </RowActionAnchor>
            ) : null}
          </li>
        ))}
      </ul>
    </PanelShell>
  );
};

/** A team still to form, or an already-formed one — a module can have
 * either, never both (a team is formed or it isn't). */
type TeamRow =
  | { kind: 'needs'; needsTeam: SelfFormedNeedsTeam }
  | { kind: 'team'; team: TeamSummary };

const teamHref = (classSlug: string, moduleSlug: string | null) =>
  moduleSlug ? `/student/${classSlug}/repos/${moduleSlug}/team` : `/student/${classSlug}/modules`;

/**
 * A simple list, like ReposPanel — every self-formed module the student is
 * part of, not just their single newest team (the old RetroTabsCard's own
 * pre-existing limitation, from before this redesign). A team still to form
 * sorts first within its own group (the one thing to act on), each group
 * newest first.
 */
const TeamsPanel = ({
  teams,
  needsTeamRows,
  classSlug,
}: {
  teams: TeamSummary[];
  needsTeamRows: SelfFormedNeedsTeam[];
  classSlug: string;
}) => {
  const web = useGitWeb();
  const rows: TeamRow[] = [
    ...needsTeamRows.map((needsTeam): TeamRow => ({ kind: 'needs', needsTeam })),
    ...teams.map((team): TeamRow => ({ kind: 'team', team })),
  ];
  if (rows.length === 0) {
    return (
      <PanelShell title="Team" subtitle={`No group ${web.terms.repos} in this class`}>
        <div className="h-full flex flex-col items-center justify-center text-center">
          <p className="text-sm text-ink-3">Nothing to show here yet.</p>
        </div>
      </PanelShell>
    );
  }
  return (
    <PanelShell title="Your teams" subtitle="Your self-formed group teams">
      <Eyebrow>TEAMS</Eyebrow>
      <ul className="flex flex-col">
        {rows.map(row => {
          if (row.kind === 'needs') {
            const { needsTeam } = row;
            return (
              <li
                key={`needs-${needsTeam.moduleSlug ?? needsTeam.moduleTitle}`}
                className="flex items-center gap-3 py-2.5 border-b border-line/60 last:border-0"
              >
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium text-ink-0 truncate">
                    {needsTeam.moduleTitle}
                  </div>
                  <div className="text-xs text-ink-3 truncate">No team yet · self-formed</div>
                </div>
                <Link to={teamHref(classSlug, needsTeam.moduleSlug)} className="btn btn-sm">
                  Choose a team
                </Link>
              </li>
            );
          }
          const { team } = row;
          return (
            <li
              key={`team-${team.moduleSlug ?? team.teamName}`}
              className="flex items-center gap-3 py-2.5 border-b border-line/60 last:border-0"
            >
              <AvatarStack
                users={team.members.map(m => ({
                  id: m.id,
                  login: m.login,
                  name: m.name,
                  avatarUrl: m.image,
                }))}
                size={24}
              />
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium text-ink-0 truncate">{team.teamName}</div>
                <div className="text-xs text-ink-3 truncate font-mono">{team.moduleTitle}</div>
              </div>
              {/* One action per row, like ReposPanel — the team page itself
                  (behind "View group") carries the repo link too, so a
                  second "Go to repo" action here would be redundant. */}
              <Link to={teamHref(classSlug, team.moduleSlug)} className={rowActionLinkClass}>
                <IconEye size={17} />
                <span>View group</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </PanelShell>
  );
};

const ReposTeamCard = ({
  repositories,
  teams,
  needsTeamRows,
  classSlug,
}: ReposTeamCardProps) => {
  // A team still to form opens on the Team tab: otherwise the prompt sits
  // behind a tab nobody has reason to click.
  const [active, setActive] = useState<TabKey>(needsTeamRows.length > 0 ? 'team' : 'repos');

  return (
    <div className="h-full flex flex-col">
      <FolderTabBar
        tabs={TAB_ORDER}
        activeKey={active}
        onChange={setActive}
        dataTour="dashboard-repos-team-tabs"
      />
      <section className="flex-1 rounded-2xl rounded-tl-none bg-panel border border-line min-h-[400px] flex flex-col">
        <div className="flex-1 p-5 sm:p-6">
          {active === 'repos' && <ReposPanel repositories={repositories} />}
          {active === 'team' && (
            <TeamsPanel teams={teams} needsTeamRows={needsTeamRows} classSlug={classSlug} />
          )}
        </div>
      </section>
    </div>
  );
};

export default ReposTeamCard;
