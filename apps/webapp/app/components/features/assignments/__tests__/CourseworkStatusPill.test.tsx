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

  it('keeps the casing of a label of its own', () => {
    expect(
      renderToStaticMarkup(<CourseworkStatusPill status="SCHEDULED" label="Nov 10" />)
    ).toContain('text-transform:none');
  });
});
