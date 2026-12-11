import { useState } from 'react';
import { Modal } from 'antd';
import { Pill } from '@classmoji/ui-components';
import AutogradingResultCard, { type AutogradingResultData } from './AutogradingResultCard';

interface AutogradingResultPillProps {
  result?: AutogradingResultData | null;
  org?: string | null;
  repoName?: string | null;
}

/**
 * Compact `X/Y` pill for a table cell. Clicking it opens a modal with the
 * per-test breakdown (the full result card) — so a row stays scannable while the
 * detail is one click away.
 */
const AutogradingResultPill = ({ result, org, repoName }: AutogradingResultPillProps) => {
  const [open, setOpen] = useState(false);

  if (!result) return <span className="text-xs text-ink-4">—</span>;

  const total = result.total_tests ?? 0;
  const passed = result.passed_tests ?? 0;
  const allPassed = total > 0 && passed === total;

  return (
    <>
      <Pill
        hue={allPassed ? 'mint' : 'rose'}
        className="cursor-pointer"
        onClick={() => setOpen(true)}
      >
        {total > 0 ? `${passed}/${total}` : result.conclusion}
      </Pill>
      <Modal
        open={open}
        onCancel={() => setOpen(false)}
        footer={null}
        title={null}
        width={420}
        centered
        styles={{ container: { borderRadius: 16, padding: 20 } }}
      >
        <AutogradingResultCard result={result} org={org} repoName={repoName} embedded />
      </Modal>
    </>
  );
};

export default AutogradingResultPill;
