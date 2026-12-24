import { Outlet, useNavigate, useParams, useLocation } from 'react-router';
import { useGitWeb } from '~/hooks/useGitWeb';
import useStore from '~/store';
import { studentsWithoutGit } from '@classmoji/utils';
import { FolderTabBar, type FolderTabDef } from '~/components/ui/FolderTabs';
import PageTitle from '~/components/ui/display/PageTitle';

const ALL_TABS: FolderTabDef[] = [
  { key: 'general', label: 'General' },
  { key: 'repos', label: 'Repositories' },
  { key: 'grades', label: 'Grades' },
  { key: 'ai', label: 'AI' },
  { key: 'content', label: 'Content' },
  // Next to Content on purpose: both are about what the classroom stores, and
  // the split between them is only where the bytes live.
  { key: 'media', label: 'Media' },
  { key: 'website', label: 'Website' },
  { key: 'team', label: 'Team' },
  { key: 'extension', label: 'Extension' },
  { key: 'danger-zone', label: 'Danger Zone', danger: true },
];

/**
 * Settings a classroom whose students need no git account has no use for:
 * repositories. Team settings (tags) stay: its teams are Classmoji rows.
 */
const NO_REPO_HIDDEN_TABS = ['repos'];

const OrgSettings = () => {
  const navigate = useNavigate();
  const { class: classSlug } = useParams();
  const location = useLocation();
  const { isGitLab, terms } = useGitWeb();
  const noRepos = useStore(state => studentsWithoutGit(state.classroom));
  // Gitlab classrooms keep the tab for webhook upkeep, under Gitlab's word.
  const tabs = ALL_TABS.filter(tab => !noRepos || !NO_REPO_HIDDEN_TABS.includes(tab.key)).map(tab =>
    tab.key === 'repos' && isGitLab ? { ...tab, label: terms.Repos } : tab
  );

  const currentTab = location.pathname.split('/').pop() || 'general';

  return (
    <div className="min-h-full flex flex-col">
      <PageTitle className="mt-2 mb-4">Settings</PageTitle>

      <div className="flex-1 flex flex-col">
        <FolderTabBar
          tabs={tabs}
          activeKey={currentTab}
          onChange={key => navigate(`/admin/${classSlug}/settings/${key}`)}
          className="overflow-x-auto"
        />

        <section className="flex-1 rounded-2xl rounded-tl-none bg-panel border border-line min-h-[calc(100vh-10rem)] p-5 sm:p-6 overflow-auto">
          <Outlet />
        </section>
      </div>
    </div>
  );
};

export default OrgSettings;
