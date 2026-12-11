import { Outlet, useNavigate, useLocation } from 'react-router';
import { FolderTabBar, type FolderTabDef } from '~/components/ui/FolderTabs';
import PageTitle from '~/components/ui/display/PageTitle';

const ALL_TABS: FolderTabDef[] = [
  { key: 'general', label: 'General' },
  { key: 'connections', label: 'Connections' },
  { key: 'appearance', label: 'Appearance' },
  { key: 'notifications', label: 'Notifications' },
  { key: 'billing', label: 'Billing' },
];

const UserSettings = () => {
  const navigate = useNavigate();
  const location = useLocation();

  const currentTab = location.pathname.split('/').pop() || 'general';

  return (
    <div className="min-h-full flex flex-col">
      <PageTitle className="mt-2 mb-4">Account Settings</PageTitle>

      <div className="flex-1 flex flex-col">
        <FolderTabBar
          tabs={ALL_TABS}
          activeKey={currentTab}
          onChange={key => navigate(`/settings/${key}`)}
          className="overflow-x-auto"
        />

        <section className="flex-1 rounded-2xl rounded-tl-none bg-panel border border-line min-h-[calc(100vh-10rem)] p-5 sm:p-6 overflow-auto">
          <Outlet />
        </section>
      </div>
    </div>
  );
};

export default UserSettings;
