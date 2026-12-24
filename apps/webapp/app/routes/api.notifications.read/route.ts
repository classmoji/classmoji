import { requireAccountSession } from '~/utils/confinedSession.server';
import { notificationService } from '@classmoji/services';
import type { Route } from './+types/route';

const parseIds = (value: FormDataEntryValue | null): string[] => {
  if (!value) return [];
  try {
    const parsed = JSON.parse(String(value));
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
};

export const action = async ({ request }: Route.ActionArgs) => {
  const { userId } = await requireAccountSession(request);
  const formData = await request.formData();

  if (formData.get('all') === 'true') {
    await notificationService.markAllRead(userId);
    return Response.json({ ok: true });
  }

  const idsRaw = formData.get('ids');
  const ids = parseIds(idsRaw);
  await notificationService.markRead(userId, ids);
  return Response.json({ ok: true });
};
