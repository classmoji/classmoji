/**
 * The permissions the owner's LTI setup screen lists: one row per scope in
 * `LTI_PERMISSIONS`, each with its scope URL to copy, when Classmoji uses it
 * and what for.
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LTI_PERMISSIONS } from '@classmoji/services/lti';
import {
  AGS_LINEITEM_READ_SCOPE,
  AGS_LINEITEM_SCOPE,
  AGS_SCORE_SCOPE,
  NRPS_SCOPE,
} from '@classmoji/services/lti-ags';
import { LtiPermissions } from '../LtiPermissions';

describe('the LTI permissions list', () => {
  it('names every scope an install grants, when it is needed and what for', () => {
    const html = renderToStaticMarkup(<LtiPermissions permissions={LTI_PERMISSIONS} />);
    const rows = html.match(/<li>/g) ?? [];
    expect(rows).toHaveLength(4);
    for (const scope of [
      AGS_SCORE_SCOPE,
      AGS_LINEITEM_READ_SCOPE,
      AGS_LINEITEM_SCOPE,
      NRPS_SCOPE,
    ]) {
      expect(html).toContain(`value="${scope}"`);
    }
    expect(html).toContain('Scores (always)');
    expect(html).toContain('Line items, read only (always)');
    expect(html).toContain('Line items (for gradebook sync)');
    expect(html).toContain('Names and roles (for gradebook sync and Classmoji accounts)');
    expect(html).toContain('Checks whether an LMS item whose score was refused was removed.');
  });
});
