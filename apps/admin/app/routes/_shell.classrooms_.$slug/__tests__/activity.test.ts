import { describe, expect, it, vi } from 'vitest';

/**
 * The classroom page's activity tab, from the rows its loader selects: a row
 * a scheduled job or a webhook wrote (no user, `data.actor` 'system') is a
 * "System" line naming its source, never a person and never a crash.
 */

vi.mock('~/utils/db.server', () => ({ requirePlatformAdmin: vi.fn(), prisma: {} }));

const { classroomActivity } = await import('../route.server');

const at = (s: number) => new Date(Date.UTC(2026, 10, 28, 12, 0, s));

describe('classroom activity lines', () => {
  it('a system row: no actor, its source as `system`, no tool repeated', () => {
    const [line] = classroomActivity(
      [
        {
          action: 'UPDATE',
          resource_type: 'ASSIGNMENT',
          timestamp: at(1),
          data: {
            actor: 'system',
            tool: 'daily_git_repo_assignments_release',
            assignment_id: 'a1',
          },
          count: 1,
          user: null,
        },
      ],
      []
    );
    expect(line).toMatchObject({
      actor: null,
      system: 'daily_git_repo_assignments_release',
      tool: null,
      text: 'update assignment',
      admin: false,
    });
  });

  it('a person’s row keeps its actor and tool; a platform row has no system source', () => {
    const lines = classroomActivity(
      [
        {
          action: 'CREATE',
          resource_type: 'PAGES',
          timestamp: at(2),
          data: { tool: 'web:pages.create' },
          count: 1,
          user: { id: 'u1', name: 'Ada' },
        },
        {
          action: 'DELETE',
          resource_type: 'PAGES',
          timestamp: at(3),
          data: { actor: 'system' },
          count: 1,
          user: null,
        },
      ],
      [{ action: 'delivery.toggle', data: { enabled: true }, created_at: at(4), actor: null }]
    );
    expect(lines.map(l => [l.system, l.actor?.id ?? null, l.tool, l.admin])).toEqual([
      [null, null, null, true],
      // A marker with no tool still reads as System, never a person.
      ['unknown', null, null, false],
      [null, 'u1', 'web:pages.create', false],
    ]);
  });

  it('a row with a user that carries the marker is never shown as that person', () => {
    // The database refuses such a row; a reader that met one still prints System.
    const [line] = classroomActivity(
      [
        {
          action: 'UPDATE',
          resource_type: 'PAGES',
          timestamp: at(5),
          data: { actor: 'system', tool: 'x' },
          count: 1,
          user: { id: 'u1', name: 'Ada' },
        },
      ],
      []
    );
    expect(line.actor).toBeNull();
    expect(line.system).toBe('x');
  });
});
