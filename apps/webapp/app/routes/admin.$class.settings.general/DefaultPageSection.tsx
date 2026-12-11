import { Button, Form, Select } from 'antd';
import { useState } from 'react';

import { useGlobalFetcher } from '~/hooks';
import { SettingSection } from '~/components';

interface DefaultPageSectionProps {
  currentDefault: string;
  publishedPages: { id: string; title: string }[];
}

const DefaultPageSection = ({ currentDefault, publishedPages }: DefaultPageSectionProps) => {
  const [defaultPage, setDefaultPage] = useState(currentDefault);

  const { fetcher } = useGlobalFetcher();

  const saveDefaultPage = () => {
    fetcher!.submit(
      {
        default_student_page: defaultPage,
      },
      {
        action: '?/saveDefaultPage',
        method: 'POST',
        encType: 'application/json',
      }
    );
  };

  // Build options: Dashboard, then the class's published pages
  const pageOptions = [
    { value: 'dashboard', label: 'Dashboard' },
    ...publishedPages.map(page => ({
      value: `page:${page.id}`,
      label: page.title,
    })),
  ];

  return (
    <SettingSection
      title="Default Student Page"
      description="Choose which page students see when they first enter your course."
    >
      <Form layout="vertical">
        <Form.Item label="Landing page">
          <Select
            value={defaultPage}
            onChange={setDefaultPage}
            options={pageOptions}
            showSearch
            optionFilterProp="label"
            style={{ width: '100%' }}
          />
        </Form.Item>

        <p className="text-sm text-ink-3 mb-4">
          Students will be automatically redirected to this page when they navigate to your course.
          {publishedPages.length === 0 && (
            <span className="block mt-2 text-amber-600 dark:text-amber-400">
              To add a page as an option, create a page and set its status to Private or Public.
            </span>
          )}
        </p>

        <Button type="primary" onClick={saveDefaultPage} data-tour="settings-save-default-page">
          Save
        </Button>
      </Form>
    </SettingSection>
  );
};

export default DefaultPageSection;
