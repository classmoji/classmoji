import { useState, useEffect } from 'react';
import { Button, InputNumber, Popover, Space } from 'antd';
import { IconCalendarPlus } from '@tabler/icons-react';
import { useRevalidator } from 'react-router';
import useSound from 'use-sound';

import { useCallout } from '@classmoji/ui-components';
import type { StudentCourseworkRow } from '@classmoji/services';
import { useNotifiedFetcher, useUser } from '~/hooks';
import useStore from '~/store';
import tokenImage from '~/assets/images/token.png';
import coinsSound from '~/assets/sounds/coins.mp3';

/** What the hours are bought on: a repo submission, or a quiz assignment. */
export type ExtensionTarget = NonNullable<StudentCourseworkRow['extend']>;

interface TokenExtensionPopoverProps {
  target: ExtensionTarget;
  /**
   * The hours that clear the lateness (the row's `suggestedExtensionHours`);
   * only presets the field.
   */
  suggestedHours: number;
  /** The price of one hour; the server prices the purchase again itself. */
  tokensPerHour: number;
  balance: number | null | undefined;
}

/** The purchase body's target field: the submission or the quiz assignment. */
export const extensionTargetBody = (target: ExtensionTarget): Record<string, string> =>
  target.kind === 'QUIZ'
    ? { assignment_id: target.assignmentId }
    : { git_repo_assignment_id: target.gitRepoAssignmentId };

/**
 * Hours can be bought at any time: ahead of the deadline, while the work is
 * late, or after it is submitted. The row decides whether Extend is offered;
 * the server re-checks every rule and the price (token.purchaseExtensionHours
 * for a repo, token.purchaseQuizExtensionHours for a quiz), and the balance
 * covers the cost.
 */
const TokenExtensionPopover = ({
  target,
  suggestedHours,
  tokensPerHour,
  balance,
}: TokenExtensionPopoverProps) => {
  // The most hours the balance pays for; unknown balance leaves the field open
  // and the purchase handler reports it.
  const maxHours =
    balance === null || balance === undefined || tokensPerHour <= 0
      ? undefined
      : Math.floor(balance / tokensPerHour);
  // Start at what clears the lateness, when the student is late and can pay.
  const [hours, setHours] = useState(() =>
    Math.max(1, Math.min(suggestedHours, maxHours ?? Infinity))
  );
  const { fetcher, notify } = useNotifiedFetcher();
  const [open, setOpen] = useState(false);
  const { user } = useUser();
  const { classroom } = useStore();
  const [play] = useSound(coinsSound, { volume: 0.6 });
  const revalidator = useRevalidator();
  const callout = useCallout();

  // Revalidate parent route data after successful purchase
  useEffect(() => {
    if (fetcher.data?.action === 'PURCHASE_EXTENSION_HOURS' && fetcher.data?.success) {
      // This will re-run the parent loader, which automatically syncs to Zustand
      revalidator.revalidate();
      // The hours just bought are no longer the ones to offer next.
      setHours(1);
    }
  }, [fetcher.data, revalidator]);

  const hide = () => {
    setOpen(false);
  };

  const handleOpenChange = (newOpen: boolean) => {
    setOpen(newOpen);
  };

  const setTime = (time: number | null) => {
    if (time === null) return;
    if (time < 1 || (maxHours !== undefined && time > Math.max(1, maxHours))) return;
    setHours(time);
  };

  const onPurchaseExtensionHours = (purchaseHours: number) => {
    // Validate all required values exist
    if (balance === null || balance === undefined) {
      callout.show({
        variant: 'error',
        title: 'Unable to determine your Extension Token balance. Please refresh the page.',
      });
      hide();
      return;
    }

    if (tokensPerHour <= 0) {
      callout.show({ variant: 'error', title: 'Token cost not configured for this assignment.' });
      hide();
      return;
    }

    if (!purchaseHours || purchaseHours <= 0) {
      callout.show({ variant: 'error', title: 'Please select a valid number of hours.' });
      hide();
      return;
    }

    const tokenCost = tokensPerHour * purchaseHours;
    if (balance < tokenCost) {
      callout.show({
        variant: 'error',
        title: `Not enough Extension Tokens. You need ${tokenCost} tokens but only have ${balance}.`,
      });
      hide();
      return;
    }

    notify('PURCHASE_EXTENSION_HOURS', 'Purchased hour(s) for assignment...');
    fetcher.submit(
      {
        student_id: user!.id,
        classroom_id: classroom!.id,
        hours_purchased: purchaseHours,
        ...extensionTargetBody(target),
      },
      {
        method: 'post',
        action: `?action=purchaseExtensionHours`,
        encType: 'application/json',
      }
    );

    hide();

    play();
  };

  // Called, not rendered as <Form />: a component defined inside this one is a
  // new type on every render, which remounts the field and drops its focus
  // each time a digit is typed.
  const renderForm = () => {
    const tokenCost = tokensPerHour > 0 ? tokensPerHour * hours : 0;
    const hasInsufficientBalance = balance !== null && balance !== undefined && balance < tokenCost;

    return (
      <div className="w-[185px]">
        <div className="flex items-center gap-1">
          <p>
            {hours} hour(s) = {tokenCost} tokens
          </p>
          <img src={tokenImage} alt="token" className="h-[19px] w-[19px]" />
        </div>
        {balance !== null && balance !== undefined && (
          <p
            className={`text-sm mt-1 ${
              hasInsufficientBalance
                ? 'text-red-500 dark:text-red-400'
                : 'text-gray-500 dark:text-gray-400'
            }`}
          >
            Balance: {balance} Extension Tokens
          </p>
        )}
        <div className="mt-4">
          <Space.Compact>
            <InputNumber
              value={hours}
              onChange={setTime}
              min={1}
              max={maxHours === undefined ? undefined : Math.max(1, maxHours)}
            />
            <Space.Addon>hour(s)</Space.Addon>
          </Space.Compact>
          <Button
            type="primary"
            className="w-full mt-4"
            onClick={() => onPurchaseExtensionHours(hours)}
            disabled={hasInsufficientBalance || tokensPerHour <= 0}
          >
            Purchase
          </Button>
        </div>
      </div>
    );
  };

  if (tokensPerHour <= 0) return null;

  return (
    <Popover
      title="Purchase extension hours"
      open={open}
      onOpenChange={handleOpenChange}
      content={renderForm()}
      placement="left"
      trigger="click"
    >
      {/* A real button, not RowActionButton: Popover clones this child to
          attach its own trigger behavior, which RowActionButton's own props
          don't forward. Same look as the row's other actions (gray-600,
          hover to ink), icon left of label like TableActionButtons'. */}
      <button
        type="button"
        aria-label="Buy extension hours"
        className="flex items-center gap-1 text-gray-600 hover:text-gray-800 dark:text-gray-300 dark:hover:text-gray-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
      >
        <IconCalendarPlus size={17} aria-hidden="true" />
        <span>Extend</span>
      </button>
    </Popover>
  );
};

export default TokenExtensionPopover;
