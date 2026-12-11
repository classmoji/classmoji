import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CourseworkStatusPill } from '../CourseworkTags';

describe('CourseworkStatusPill', () => {
  it('passes extra props to the pill, as a Tooltip around it needs', () => {
    const html = renderToStaticMarkup(
      <CourseworkStatusPill
        ref={createRef<HTMLSpanElement>()}
        status="NOT_SUBMITTED"
        aria-describedby="tip"
        className="ant-tooltip-open"
      />
    );
    expect(html).toContain('aria-describedby="tip"');
    expect(html).toContain('class="pill pill-honey ant-tooltip-open"');
  });

  it('shows a label of its own in place of the status', () => {
    expect(
      renderToStaticMarkup(<CourseworkStatusPill status="SCHEDULED" label="Opens Nov 10" />)
    ).toBe('<span class="pill pill-indigo">Opens Nov 10</span>');
  });
});
