import { Button, Form, Radio } from 'antd';
import { useEffect, useState } from 'react';

import { useGlobalFetcher } from '~/hooks';
import { SettingSection } from '~/components';

export type LearnerNameMode = 'full' | 'first_initial';

export const LEARNER_NAME_OPTIONS: ReadonlyArray<{ value: LearnerNameMode; label: string }> = [
  { value: 'full', label: 'Full name' },
  { value: 'first_initial', label: 'First name and last initial (default for Coursera courses)' },
];

interface LearnerNamesSectionProps {
  /** The mode learners see each other in now: the owner's choice, else the default. */
  current: LearnerNameMode;
}

/**
 * How a learner's name shows to other learners: on team pages, in forms'
 * roster options and peer reviews, and on page comments. The teaching team
 * always sees full names, and everyone sees their own name in full.
 */
const LearnerNamesSection = ({ current }: LearnerNamesSectionProps) => {
  const [mode, setMode] = useState<LearnerNameMode>(current);
  const { fetcher } = useGlobalFetcher();

  useEffect(() => setMode(current), [current]);

  const save = () => {
    fetcher!.submit(
      { learner_name_display: mode },
      { action: '?/saveLearnerNames', method: 'POST', encType: 'application/json' }
    );
  };

  return (
    <SettingSection
      title="Learner names"
      description="How a learner's name shows to other learners on team pages, team submissions, forms and page comments. The teaching team always sees full names."
    >
      <Form layout="vertical">
        <Form.Item label="Learner names shown to other learners">
          <Radio.Group
            value={mode}
            onChange={event => setMode(event.target.value as LearnerNameMode)}
            aria-label="Learner names shown to other learners"
          >
            <div className="flex flex-col gap-2">
              {LEARNER_NAME_OPTIONS.map(option => (
                <Radio key={option.value} value={option.value}>
                  <span className="text-ink-1">{option.label}</span>
                </Radio>
              ))}
            </div>
          </Radio.Group>
        </Form.Item>

        <Button type="primary" onClick={save} disabled={mode === current}>
          Save
        </Button>
      </Form>
    </SettingSection>
  );
};

export default LearnerNamesSection;
