import { useState } from 'react';
import { useFormContext, Controller } from 'react-hook-form';
import { Input, Select, Avatar, Button, Checkbox, Divider, Spin } from 'antd';
import { PlusOutlined, LoadingOutlined, EditOutlined } from '@ant-design/icons';
import { useGitHubAppInstallPopup } from '~/hooks';
import { sanitizeRepoName } from '@classmoji/utils';
import type { GitOrganizationOption } from './types';
import { slugify, slugifyInput } from './utils';

interface AvailabilityResponse {
  slug_available: boolean;
  slug_suggestion?: string;
}

interface StepBasicInfoProps {
  gitOrgs: GitOrganizationOption[];
  slugPreview: string;
  githubAppName?: string | null;
  availability?: AvailabilityResponse;
  availabilityLoading?: boolean;
  selectedOrgLogin: string;
  contentRepoSuggestion: string;
  effectiveContentRepo: string;
}

const StepBasicInfo = ({
  gitOrgs,
  slugPreview,
  githubAppName,
  availability,
  availabilityLoading,
  selectedOrgLogin,
  contentRepoSuggestion,
  effectiveContentRepo,
}: StepBasicInfoProps) => {
  const {
    control,
    setValue,
    watch,
    formState: { errors },
  } = useFormContext();
  const { openInstallPopup, isRefreshing } = useGitHubAppInstallPopup(githubAppName ?? undefined);

  const slugOverride = watch('slug') as string | undefined;
  const effectiveSlug = slugOverride && slugOverride.length > 0 ? slugOverride : slugPreview;

  const [editingSlug, setEditingSlug] = useState(false);
  const [editingContentRepo, setEditingContentRepo] = useState(false);

  const showResult = !!effectiveSlug && !availabilityLoading && !!availability;
  const slugTaken = showResult && availability!.slug_available === false;
  const slugAvailable = showResult && availability!.slug_available === true;

  const applySuggestion = () => {
    if (availability?.slug_suggestion) {
      setValue('slug', availability.slug_suggestion, {
        shouldDirty: true,
        shouldValidate: true,
      });
      setEditingSlug(false);
    }
  };

  // Custom dropdown footer with "Install on another organization" button
  const popupRender = (menu: React.ReactNode) => (
    <>
      {menu}
      <Divider style={{ margin: '8px 0' }} />
      <div style={{ padding: '4px 8px' }}>
        <Button
          type="text"
          icon={isRefreshing ? <LoadingOutlined /> : <PlusOutlined />}
          onClick={e => {
            e.stopPropagation();
            openInstallPopup();
          }}
          disabled={isRefreshing}
          className="w-full text-left"
        >
          {isRefreshing ? 'Refreshing organizations...' : 'Install on another organization'}
        </Button>
      </div>
    </>
  );

  return (
    <Spin spinning={isRefreshing} description="Refreshing organizations...">
      <div className="space-y-4">
        <div>
          <p className="block text-sm font-medium mb-1">
            <span className="text-red-500">*</span> Github Organization
          </p>
          <Controller
            name="git_org_id"
            control={control}
            rules={{ required: 'Please select a Github organization' }}
            render={({ field }) => (
              <span data-onboarding="create-class">
                <Select
                  {...field}
                  placeholder="Select Github Organization"
                  className="w-full"
                  status={errors.git_org_id ? 'error' : ''}
                  popupRender={popupRender}
                >
                  {gitOrgs.map(org => (
                    <Select.Option key={org.id} value={org.id}>
                      <div className="flex items-center gap-2">
                        <Avatar src={org.avatar_url} size={20} />
                        <span>{org.login}</span>
                        {org.classrooms.length > 0 && (
                          <span className="text-ink-3">
                            ({org.classrooms.length} classroom
                            {org.classrooms.length !== 1 ? 's' : ''})
                          </span>
                        )}
                      </div>
                    </Select.Option>
                  ))}
                </Select>
              </span>
            )}
          />
          {errors.git_org_id && (
            <span className="text-red-500 text-sm">{errors.git_org_id.message as string}</span>
          )}
        </div>

        <div>
          <p className="block text-sm font-medium mb-1">
            <span className="text-red-500">*</span> Classroom Name
          </p>
          <Controller
            name="name"
            control={control}
            rules={{ required: 'Please enter a classroom name' }}
            render={({ field }) => (
              <Input
                {...field}
                placeholder="e.g., CS 101, Introduction to Programming"
                status={errors.name ? 'error' : ''}
                onChange={e => {
                  field.onChange(e);
                  // Reset any manual slug override so the slug re-derives from name,
                  // unless the user is actively editing the slug field.
                  if (!editingSlug) {
                    setValue('slug', '', { shouldDirty: false });
                  }
                  // Same for the content-repo override: re-derive from the
                  // fresh slug unless the user is editing it right now.
                  if (!editingContentRepo) {
                    setValue('content_repo', '', { shouldDirty: false });
                  }
                }}
              />
            )}
          />
          {errors.name && (
            <span className="text-red-500 text-sm">{errors.name.message as string}</span>
          )}
        </div>

        {(slugPreview || slugOverride) && (
          <div>
            <div className="flex items-center gap-2 text-sm text-ink-2">
              <span>Slug:</span>
              {editingSlug ? (
                <Controller
                  name="slug"
                  control={control}
                  render={({ field }) => (
                    <Input
                      {...field}
                      size="small"
                      style={{ width: 240 }}
                      onChange={e => field.onChange(slugifyInput(e.target.value))}
                      onBlur={() => {
                        field.onChange(slugify(field.value ?? ''));
                        field.onBlur();
                        setEditingSlug(false);
                      }}
                      autoFocus
                    />
                  )}
                />
              ) : (
                <>
                  <code
                    className={
                      slugTaken
                        ? 'bg-red-100 dark:bg-red-900/30 text-red-800 dark:text-red-200 px-2 py-1 rounded'
                        : 'bg-yellow-100 dark:bg-yellow-900/30 text-yellow-800 dark:text-yellow-200 px-2 py-1 rounded'
                    }
                  >
                    {effectiveSlug}
                  </code>
                  <button
                    type="button"
                    onClick={() => setEditingSlug(true)}
                    className="text-xs text-ink-3 hover:text-ink-1"
                    aria-label="Edit slug"
                  >
                    <EditOutlined /> edit
                  </button>
                </>
              )}
            </div>

            {/* Availability feedback */}
            <div className="mt-1 text-sm min-h-[1.25rem]">
              {availabilityLoading && <span className="text-ink-4">Checking availability…</span>}
              {!availabilityLoading && slugAvailable && (
                <span className="text-emerald-600 dark:text-emerald-400">✓ available</span>
              )}
              {!availabilityLoading && slugTaken && (
                <span className="text-red-600 dark:text-red-400 inline-flex items-center gap-2 flex-wrap">
                  <span>
                    &lsquo;{effectiveSlug}&rsquo; is taken
                    {availability?.slug_suggestion ? (
                      <>
                        {' '}
                        — try &lsquo;
                        <span className="font-mono">{availability.slug_suggestion}</span>&rsquo;
                      </>
                    ) : null}
                  </span>
                  {availability?.slug_suggestion && (
                    <button
                      type="button"
                      onClick={applySuggestion}
                      className="px-2 py-0.5 rounded border border-red-300 dark:border-red-700 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-900/40 text-xs"
                    >
                      Use suggestion
                    </button>
                  )}
                </span>
              )}
            </div>
          </div>
        )}

        {/* Content repo: the FULL repo name, fully editable (no fixed prefix).
            Defaults to `content-{namespace}` and keeps re-deriving until the
            user overrides it. Shown once an org is selected and a slug exists
            to derive from. */}
        {(slugPreview || slugOverride) && selectedOrgLogin && (
          <div>
            <div className="flex items-center gap-2 text-sm text-ink-2 flex-wrap">
              <span>Content repo:</span>
              {editingContentRepo ? (
                <Controller
                  name="content_repo"
                  control={control}
                  render={({ field }) => (
                    <Input
                      {...field}
                      size="small"
                      style={{ width: 340 }}
                      value={(field.value as string) || contentRepoSuggestion}
                      // Per-keystroke: only lowercase + drop disallowed chars.
                      // The FULL sanitize (edge-dash/dot trim) must wait for
                      // blur — running it per keystroke eats every hyphen the
                      // moment it is typed, because it is trailing right then.
                      onChange={e =>
                        field.onChange(e.target.value.toLowerCase().replace(/[^a-z0-9._-]+/g, '-'))
                      }
                      onBlur={() => {
                        field.onBlur();
                        const finalValue = sanitizeRepoName((field.value as string) ?? '');
                        // An override equal to the suggestion is not an override.
                        setValue(
                          'content_repo',
                          finalValue === contentRepoSuggestion ? '' : finalValue,
                          { shouldDirty: false }
                        );
                        setEditingContentRepo(false);
                      }}
                      autoFocus
                    />
                  )}
                />
              ) : (
                <>
                  <code className="bg-page-over px-2 py-1 rounded">
                    <span className="text-ink-3">{selectedOrgLogin}/</span>
                    <span className="font-semibold text-ink-0">{effectiveContentRepo}</span>
                  </code>
                  <button
                    type="button"
                    onClick={() => setEditingContentRepo(true)}
                    className="text-xs text-ink-3 hover:text-ink-1"
                    aria-label="Edit content repo name"
                  >
                    <EditOutlined /> edit
                  </button>
                </>
              )}
            </div>
            <div className="mt-1 text-xs text-ink-3">
              The Github repository that will store this classroom&rsquo;s pages &amp; slides
              content. It must not already exist.
            </div>
          </div>
        )}

        <div>
          <Controller
            name="students_without_git"
            control={control}
            render={({ field }) => (
              <Checkbox
                checked={field.value === true}
                onChange={e => field.onChange(e.target.checked)}
              >
                Students don&rsquo;t need a Github account
              </Checkbox>
            )}
          />
          <div className="mt-1 text-xs text-ink-3">
            Students join with their email and hand in work through Classmoji. The class has no
            student repositories until you require an account in its settings.
          </div>
        </div>
      </div>
    </Spin>
  );
};

export default StepBasicInfo;
