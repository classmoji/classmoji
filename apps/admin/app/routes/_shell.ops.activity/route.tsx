import { Form, Link, useLoaderData, useSearchParams } from 'react-router';
import { Pill, type PillHue } from '@classmoji/ui-components';
import { Empty, FilterPills, Pager, Sheet, TABLE_HEAD } from '~/components/ui';
import { useNow } from '~/hooks/useNow';
import { formatDateTime, relativeTime } from '~/utils/time';
import { loadActivity } from './route.server';

export const loader = loadActivity;

export const meta = () => [{ title: 'Activity log · Classmoji Admin' }];

// Relabeled by meaning (not by prior per-action color): read/view action ->
// Neutral, approve -> Mint, decline/delete -> Rose, toggle/settings change ->
// Indigo.
const ACTION_CHIP: Record<string, { label: string; hue: PillHue }> = {
  impersonate: { label: 'View as', hue: 'neutral' },
  'impersonate.request': { label: 'View as (asked)', hue: 'neutral' },
  'impersonate.start': { label: 'View as', hue: 'neutral' },
  'impersonate.end': { label: 'View as ended', hue: 'neutral' },
  'delivery.toggle': { label: 'Delivery', hue: 'indigo' },
  'delivery.bulk': { label: 'Delivery (bulk)', hue: 'indigo' },
  'user.view': { label: 'Opened person', hue: 'neutral' },
  'classroom.view': { label: 'Opened classroom', hue: 'neutral' },
  'people.list.view': { label: 'Opened people', hue: 'neutral' },
  'classrooms.list.view': { label: 'Opened classrooms', hue: 'neutral' },
  'home.view': { label: 'Opened Home', hue: 'neutral' },
  'search.view': { label: 'Searched', hue: 'neutral' },
  export: { label: 'Export', hue: 'neutral' },
  'classroom.delete': { label: 'Classroom deleted', hue: 'rose' },
  'classroom.delete_sandboxes': { label: 'Sandboxes removed', hue: 'rose' },
  'gitlab_instance.approve': { label: 'Gitlab approved', hue: 'mint' },
  'gitlab_instance.reject': { label: 'Gitlab declined', hue: 'rose' },
  'gitlab_instance.toggle': { label: 'Gitlab on/off', hue: 'indigo' },
  'gitlab_instance.credentials': { label: 'Gitlab credentials', hue: 'indigo' },
  'address.support_change.issue': { label: 'Change address sent', hue: 'amber' },
  'address.support_change.confirm': { label: 'Address changed', hue: 'amber' },
  'lti.installs.view': { label: 'Opened LTI installs', hue: 'neutral' },
  'lti.course_links.view': { label: 'Opened LTI course links', hue: 'neutral' },
  'lti.platform.create': { label: 'LTI platform added', hue: 'mint' },
  'lti.platform.update': { label: 'LTI platform edited', hue: 'indigo' },
  'lti.platform.disable': { label: 'LTI platform on/off', hue: 'indigo' },
  'lti.install.prove': { label: 'LTI first launch', hue: 'indigo' },
  'lti.install.approve': { label: 'LTI install approved', hue: 'mint' },
  'lti.install.disable': { label: 'LTI install on/off', hue: 'indigo' },
  'lti.install.delete': { label: 'LTI install deleted', hue: 'rose' },
  'lti.course_link.approve': { label: 'LTI link approved', hue: 'mint' },
  'lti.course_link.reject': { label: 'LTI link rejected', hue: 'rose' },
  'lti.course_link.disable': { label: 'LTI link on/off', hue: 'indigo' },
  'lti.pairing.undo': { label: 'LMS links undone', hue: 'rose' },
  'lti.linked_account.report': { label: 'LMS link reported', hue: 'amber' },
  'lti.key.create': { label: 'LTI key', hue: 'indigo' },
};

const ActivityLog = () => {
  const { rows, total, page, pageSize, kinds, actors, actor } = useLoaderData<typeof loader>();
  const [params] = useSearchParams();
  const keep = [...params.entries()].filter(([k]) => k !== 'actor' && k !== 'page');
  const now = useNow();

  return (
    <Sheet className="min-h-[calc(100vh-14rem)]">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3 px-1">
        <FilterPills param="kind" options={kinds} />
        <Form method="get" onChange={e => e.currentTarget.requestSubmit()}>
          {keep.map(([k, v]) => (
            <input key={k} type="hidden" name={k} value={v} />
          ))}
          <label htmlFor="activity-actor" className="text-xs text-ink-3 mr-2">
            Admin
          </label>
          <select
            id="activity-actor"
            name="actor"
            defaultValue={actor}
            className="rounded-md border border-line bg-panel px-2 py-1 text-sm text-ink-0"
          >
            <option value="">Anyone</option>
            {actors.map(a => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </Form>
      </div>

      {rows.length === 0 ? (
        <Empty
          title="Nothing recorded"
          hint="View as, content-delivery changes and page views appear here."
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className={TABLE_HEAD}>
                <th className="font-semibold py-2 pr-3">When</th>
                <th className="font-semibold py-2 pr-3">Admin</th>
                <th className="font-semibold py-2 pr-3">Action</th>
                <th className="font-semibold py-2 pr-3">What</th>
                <th className="font-semibold py-2">Detail</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => {
                const chip = ACTION_CHIP[r.action] ?? {
                  label: r.action,
                  hue: 'neutral' as PillHue,
                };
                return (
                  <tr key={r.id} className="border-t border-line row-hover">
                    <td
                      className="py-1.5 pr-3 text-ink-3 whitespace-nowrap tabular-nums"
                      title={formatDateTime(r.at)}
                    >
                      {relativeTime(r.at, now)}
                    </td>
                    <td className="py-1.5 pr-3 whitespace-nowrap">
                      {r.actor ? (
                        <Link to={`/people/${r.actor.id}`} className="text-ink-1 hover:underline">
                          {r.actor.name ?? 'Unnamed'}
                        </Link>
                      ) : r.system ? (
                        <span className="text-ink-3">{r.system}</span>
                      ) : (
                        <span className="text-ink-4">deleted user</span>
                      )}
                    </td>
                    <td className="py-1.5 pr-3">
                      <Pill hue={chip.hue}>{chip.label}</Pill>
                    </td>
                    <td className="py-1.5 pr-3 text-ink-1">
                      {r.href ? (
                        <Link to={r.href} className="hover:underline">
                          {r.text}
                        </Link>
                      ) : (
                        r.text
                      )}
                    </td>
                    <td className="py-1.5 text-ink-3">
                      {r.reason ? `“${r.reason}”` : (r.filter ?? '')}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <Pager page={page} pageSize={pageSize} total={total} />
    </Sheet>
  );
};

export default ActivityLog;
