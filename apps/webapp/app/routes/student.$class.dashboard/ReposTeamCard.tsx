import { useState } from 'react';
import { Link } from 'react-router';
import { Avatar, Tooltip } from 'antd';
import { IconBrandGithub } from '@tabler/icons-react';
import { FolderTabBar, type FolderTabDef } from '~/components/ui/FolderTabs';
import SeeAllLink from '~/components/ui/links/SeeAllLink';
import RowActionAnchor from '~/components/ui/buttons/RowActionAnchor';
import { GitlabLogo } from '~/components/ui/display/GitlabLogo';
import { useGitWeb } from '~/hooks/useGitWeb';
import { Eyebrow, PanelShell, fromNow, initials } from './dashboardPanels';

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
  repoUrl: string | null;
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
  team: TeamSummary | null;
  needsTeam: SelfFormedNeedsTeam | null;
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

const TeamPanel = ({
  team,
  needsTeam,
  classSlug,
}: {
  team: TeamSummary | null;
  needsTeam: SelfFormedNeedsTeam | null;
  classSlug: string;
}) => {
  const web = useGitWeb();
  // A team still to form outranks one already formed: it is what the student
  // has to act on.
  if (team && !needsTeam) {
    const footer = (
      <>
        <SeeAllLink
          to={
            team.moduleSlug
              ? `/student/${classSlug}/repos/${team.moduleSlug}/team`
              : `/student/${classSlug}/modules`
          }
          icon={false}
        >
          View group
        </SeeAllLink>
        {team.repoUrl ? (
          // Same RowActionAnchor as ReposPanel's own "Go to repo" — one
          // consistent look for the same action everywhere on this page,
          // not a second, bespoke dark-pill button for the team variant.
          <RowActionAnchor
            href={team.repoUrl}
            icon={web.isGitLab ? <GitlabLogo size={17} /> : <IconBrandGithub size={17} />}
            newTab
          >
            Go to repo
          </RowActionAnchor>
        ) : (
          <span />
        )}
      </>
    );
    return (
      <PanelShell
        title={team.teamName}
        subtitle={<span className="font-mono text-xs text-ink-3">{team.moduleTitle}</span>}
        footer={footer}
      >
        <Eyebrow>MEMBERS</Eyebrow>
        <div className="flex items-center gap-2">
          <Avatar.Group max={{ count: 6 }}>
            {team.members.map(m => (
              <Tooltip key={m.id} title={m.name || m.login || ''}>
                <Avatar src={m.image ?? undefined} size={32}>
                  {initials(m.name, m.login)}
                </Avatar>
              </Tooltip>
            ))}
          </Avatar.Group>
          <span className="text-xs text-ink-3 ml-1">
            {team.members.length} {team.members.length === 1 ? 'member' : 'members'}
          </span>
        </div>
      </PanelShell>
    );
  }
  if (needsTeam) {
    return (
      <PanelShell title="No team yet" subtitle={`${needsTeam.moduleTitle} is self-formed.`}>
        <div className="h-full flex flex-col items-center justify-center text-center">
          {/* The one thing to do in this empty state — a primary Button
              (applied to a Link: Button itself only renders a <button>,
              and this has to navigate), not SeeAllLink, whose own job is a
              card's trailing "see everything" link, not a call to action. */}
          <Link
            to={
              needsTeam.moduleSlug
                ? `/student/${classSlug}/repos/${needsTeam.moduleSlug}/team`
                : `/student/${classSlug}/modules`
            }
            className="btn btn-primary"
          >
            Choose a team
          </Link>
        </div>
      </PanelShell>
    );
  }
  return (
    <PanelShell title="Team" subtitle={`No group ${web.terms.repos} in this class`}>
      <div className="h-full flex flex-col items-center justify-center text-center">
        <p className="text-sm text-ink-3">Nothing to show here yet.</p>
      </div>
    </PanelShell>
  );
};

const ReposTeamCard = ({ repositories, team, needsTeam, classSlug }: ReposTeamCardProps) => {
  // A team still to form opens on the Team tab: otherwise the prompt sits
  // behind a tab nobody has reason to click.
  const [active, setActive] = useState<TabKey>(needsTeam ? 'team' : 'repos');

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
            <TeamPanel team={team} needsTeam={needsTeam} classSlug={classSlug} />
          )}
        </div>
      </section>
    </div>
  );
};

export default ReposTeamCard;
