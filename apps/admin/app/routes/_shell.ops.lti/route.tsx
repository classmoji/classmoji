import { NavLink, Outlet } from 'react-router';
import type { LoaderFunctionArgs } from 'react-router';
import { requirePlatformAdmin } from '~/utils/db.server';

/**
 * Ops → LTI: the LMS platforms Classmoji accepts launches from, the installs
 * owners register on them, the course links that bind LMS courses to
 * classrooms, and Classmoji's own signing keys. Each screen's loader and
 * action checks the platform admin itself.
 */
export async function loader({ request }: LoaderFunctionArgs) {
  await requirePlatformAdmin(request);
  return null;
}

const TABS = [
  { to: '/ops/lti', label: 'Platforms', end: true },
  { to: '/ops/lti/installs', label: 'Installs', end: false },
  { to: '/ops/lti/links', label: 'Course links', end: false },
  { to: '/ops/lti/keys', label: 'Tool keys', end: false },
];

export default function Lti() {
  return (
    <>
      <nav className="flex flex-wrap gap-1 mb-3 text-sm" aria-label="LTI sections">
        {TABS.map(t => (
          <NavLink
            key={t.to}
            to={t.to}
            end={t.end}
            className={({ isActive }) =>
              `rounded-md px-3 py-1 ${isActive ? 'bg-nav-hover text-ink-0 font-medium' : 'text-ink-2 hover:text-ink-0'}`
            }
          >
            {t.label}
          </NavLink>
        ))}
      </nav>
      <Outlet />
    </>
  );
}
