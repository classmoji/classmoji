import type { LoaderFunctionArgs } from 'react-router';
import { requirePlatformAdmin } from '~/utils/db.server';
import { insightsRange, loadInsightsSections } from '~/utils/insights.server';
import { loadKpis, loadLatestActivity } from '~/utils/metrics.server';
import { REPORTING_TZ } from '~/utils/time';
import { auditListView } from '~/utils/audit.server';

/**
 * Home: how the week is going (the KPI tiles), the growth reports (Growth,
 * Activation, Adoption, Email domains) and the latest activity.
 *
 * The tiles and reports are the slow part, so they stream: the page renders
 * with the activity feed, and each block fills in when its queries finish.
 */
export async function loadHome({ request }: LoaderFunctionArgs) {
  const { user: admin } = await requirePlatformAdmin(request);
  const now = new Date();
  const range = insightsRange(new URL(request.url));
  // The latest activity names people: one row per load, written before
  // anything is read for the page (so no started query is left behind when
  // the row cannot be written and the load fails).
  await auditListView(request, {
    actorId: admin.id,
    action: 'home.view',
    targetType: 'home',
    filters: [['range', range]],
  });
  const kpis = loadKpis(now);
  const insights = loadInsightsSections(now, range);
  const activity = await loadLatestActivity(10);
  return {
    generatedAt: now.toISOString(),
    timeZone: REPORTING_TZ,
    range,
    kpis,
    ...insights,
    activity,
  };
}

export type HomeData = Awaited<ReturnType<typeof loadHome>>;
