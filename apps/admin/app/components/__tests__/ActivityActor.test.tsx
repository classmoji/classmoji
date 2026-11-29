import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-router', () => ({
  Link: ({ to, className, children }: { to: string; className?: string; children: unknown }) => (
    <a href={to} className={className}>
      {children as never}
    </a>
  ),
}));

const { ActivityActor } = await import('../ActivityActor');

const text = (html: string) => html.replace(/<[^>]+>/g, '').replace(/&#x27;/g, "'");

describe('the activity line’s actor', () => {
  it('reads "System · <source>" for a row a job or webhook wrote, with no link', () => {
    const html = renderToString(<ActivityActor actor={null} system="daily_release" />);
    expect(text(html)).toBe('System · daily_release');
    expect(html).not.toContain('href=');
  });

  it('links a person to their page', () => {
    const html = renderToString(<ActivityActor actor={{ id: 'u1', name: 'Ada' }} system={null} />);
    expect(html).toContain('href="/people/u1"');
    expect(text(html)).toBe('Ada');
  });

  it('reads "Someone" for a row that names no one', () => {
    expect(text(renderToString(<ActivityActor actor={null} system={null} />))).toBe('Someone');
  });
});
