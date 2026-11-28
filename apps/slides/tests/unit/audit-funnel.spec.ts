/**
 * The slides app's audit funnel (`app/utils/audit.server.ts`): a row written
 * while a platform admin views as the user carries `impersonated_by`, the
 * admin's id, beside the tool; the user's own row carries no such key. The
 * `slides:` tool name is required by the row's type (checked by `tsc`).
 */
import { test, expect } from '@playwright/test';

import { attributedRow, type SlidesAuditRow } from '../../app/utils/audit.server.ts';

const row: SlidesAuditRow = {
  user_id: 'user-1',
  classroom_id: 'class-1',
  role: 'TEACHER',
  resource_type: 'SLIDES',
  resource_id: 'slide-1',
  action: 'UPDATE',
  data: { tool: 'slides:slide.rename', fields: ['title'] },
};

test.describe('slides audit funnel', () => {
  test('adds the viewing admin to a row written under View as', () => {
    expect(attributedRow(row, 'admin-9')).toEqual({
      ...row,
      data: { tool: 'slides:slide.rename', fields: ['title'], impersonated_by: 'admin-9' },
    });
  });

  test("leaves the user's own row as it is", () => {
    expect(attributedRow(row, null)).toEqual(row);
  });

  test('names every row with a slides: tool', () => {
    // @ts-expect-error a tool outside the slides: namespace is not a slides row
    const bad: SlidesAuditRow = { ...row, data: { tool: 'web:slides.status' } };
    expect(bad.data.tool.startsWith('slides:')).toBe(false);
  });
});
