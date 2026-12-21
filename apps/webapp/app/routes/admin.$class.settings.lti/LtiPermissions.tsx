import type { LTI_PERMISSIONS } from '@classmoji/services/lti';
import { CopyField } from './CopyField';

/** One LTI Advantage permission, as `LTI_PERMISSIONS` lists it (a type only: nothing of the server's ships). */
export type LtiPermission = (typeof LTI_PERMISSIONS)[number];

/** When Classmoji uses each permission. */
const NEEDED: Record<LtiPermission['needed'], string> = {
  always: 'always',
  gradebook_sync: 'for gradebook sync',
  roster: 'for gradebook sync and Classmoji accounts',
};

/** The permissions (scopes) an install grants Classmoji: each scope's URL, when and what for. */
export function LtiPermissions({ permissions }: { permissions: readonly LtiPermission[] }) {
  return (
    <ul data-lti-permissions className="max-w-2xl space-y-4">
      {permissions.map(permission => (
        <li key={permission.scope}>
          <CopyField
            label={`${permission.name} (${NEEDED[permission.needed]})`}
            value={permission.scope}
            hint={permission.use}
          />
        </li>
      ))}
    </ul>
  );
}
