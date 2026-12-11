import { useNavigate, Outlet } from 'react-router';

import { TokensLog, ButtonNew } from '~/components';
import { Panel } from '@classmoji/ui-components';
import { ClassmojiService } from '@classmoji/services';
import { requireClassroomAdmin } from '~/utils/routeAuth.server';
import { recordView } from '~/utils/viewAudit.server';
import type { Route } from './+types/route';

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const classSlug = params.class!;

  const gate = await requireClassroomAdmin(request, classSlug, {
    resourceType: 'TOKEN_HISTORY',
    action: 'view_transactions',
  });
  const { classroom } = gate;

  const transactions = await ClassmojiService.token.findTransactions({
    classroom_id: classroom.id,
  });
  const students = await ClassmojiService.classroomMembership.findUsersByRole(
    classroom.id,
    'STUDENT',
    {
      // Not the class creator's test student ("Student view").
      is_test_student: false,
    }
  );
  // Every student's token ledger.
  await recordView(request, gate, {
    resourceType: 'TOKEN_HISTORY',
    tool: 'web:tokens.view',
    data: { count: transactions.length },
  });
  return { transactions, students };
};

const AdminTokensLog = ({ loaderData }: Route.ComponentProps) => {
  const { transactions, students } = loaderData;
  const navigate = useNavigate();

  // Calculate token statistics
  const _totalTransactions = transactions.length;

  return (
    <div className="min-h-full relative">
      <Outlet />{' '}
      <div className="flex items-center justify-between gap-3 mt-2 mb-4">
        <h1 className="text-lg font-semibold text-ink-1">Extension Tokens</h1>

        <span data-tour="tokens-assign">
          <ButtonNew action={() => navigate('../tokens/new', { relative: 'path' })}>
            Assign Extension Tokens
          </ButtonNew>
        </span>
      </div>
      <Panel className="p-5 sm:p-6 min-h-[calc(100vh-10rem)]">
        <TokensLog
          transactions={transactions}
          rowKey={(record: Record<string, unknown>) => record.id as string}
          students={students}
        />
      </Panel>
    </div>
  );
};

export default AdminTokensLog;
