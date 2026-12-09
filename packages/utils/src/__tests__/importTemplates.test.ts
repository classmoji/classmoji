import { describe, expect, it } from 'vitest';
import {
  TEMPLATE_COPY_PLAN_NOTE,
  TEMPLATE_WARNINGS_MAX,
  templateCopyPlanLines,
} from '../importTemplates.ts';

describe("templateCopyPlanLines: the plan's template lines", () => {
  const targetOrg = { provider: 'GITHUB', login: 'target-org' };
  const sourceOrg = { provider: 'GITHUB', login: 'source-org' };
  const unreadable = (owner: string) =>
    `template ${owner}/t: not readable from target-org — keeping the original link`;

  it("puts the plan's one line first, then each template no installation reads", () => {
    expect(
      templateCopyPlanLines({
        rows: [{ template: 'elsewhere/t' }, { template: 'source-org/t' }],
        sourceOrg,
        targetOrg,
      })
    ).toEqual([TEMPLATE_COPY_PLAN_NOTE, unreadable('elsewhere')]);
  });

  it('gives no plan line when no template is read, and nothing for no template', () => {
    expect(
      templateCopyPlanLines({ rows: [{ template: 'elsewhere/t' }], sourceOrg, targetOrg })
    ).toEqual([unreadable('elsewhere')]);
    expect(templateCopyPlanLines({ rows: [{ template: null }], sourceOrg, targetOrg })).toEqual([]);
  });

  it('keeps the plan line within the first 50 lines whatever the number of warnings', () => {
    const rows = [
      ...Array.from({ length: 60 }, (_, n) => ({ template: `far-${n}/t` })),
      { template: 'source-org/t' },
    ];
    const lines = templateCopyPlanLines({ rows, sourceOrg, targetOrg });
    expect(lines[0]).toBe(TEMPLATE_COPY_PLAN_NOTE);
    expect(lines).toHaveLength(1 + TEMPLATE_WARNINGS_MAX);
  });
});
