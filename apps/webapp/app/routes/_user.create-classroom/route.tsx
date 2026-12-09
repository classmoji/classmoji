import { redirect, useNavigate, useFetcher, useSearchParams, useRevalidator } from 'react-router';
import { GithubOutlined } from '@ant-design/icons';
import { GitlabLogo } from '~/components/ui/display/GitlabLogo';
import { fallbackMode } from '~/utils/sessionMode.server';
import { useState, useEffect, useRef } from 'react';
import { useForm, FormProvider } from 'react-hook-form';
import { App, Button, Card, Alert, Steps, Spin } from 'antd';

import { getAuthSession, clearRevokedToken } from '@classmoji/auth/server';
import { useGlobalFetcher, useGitHubAppInstallPopup } from '~/hooks';
import { ClassmojiService, GitHubProvider } from '@classmoji/services';
import { ActionTypes } from '~/constants';
import getPrisma from '@classmoji/database';
import { defaultContentRepoName, suggestContentNamespace } from '@classmoji/utils';

import StepBasicInfo from './StepBasicInfo';
import StepImportModules from './StepImportModules';
import StepReview from './StepReview';
import { slugify, STEPS } from './utils';
import { browserTimeZone } from '~/utils/browserTimeZone';
import ActiveClassLimitModal from '~/components/features/plan/ActiveClassLimitModal';
import type { ActiveClassLimitData } from '~/components/features/plan/ActiveClassLimitModal';
import type { GitOrganizationOption, ImportSelections } from './types';
import { loadGitLabOptions } from './gitlabOptions.server';
import { loadImportableClassrooms } from './importSources.server';
import {
  readViewerOrganizations,
  type GithubViewerOrganization,
} from '~/utils/githubOrgAdmin.server';
import GitLabClassroomForm from './GitLabClassroomForm';
import NativeClassroomForm from './NativeClassroomForm';
import type { Route } from './+types/route';

export const loader = async ({ request }: Route.LoaderArgs) => {
  const authData = await getAuthSession(request);

  if (!authData) return redirect('/');
  // Which side to create on: `?provider=github|gitlab` (the switch at the top
  // of the form), else the person's main account: Github if connected, else
  // Gitlab.
  const accounts = await getPrisma().account.findMany({
    where: {
      user_id: authData.userId,
      provider_id: { in: ['github', 'gitlab'] },
      username: { not: null },
    },
    select: { provider_id: true },
  });
  const hasGithubAccount = accounts.some(a => a.provider_id === 'github');
  const hasGitlabAccount = accounts.some(a => a.provider_id === 'gitlab');
  const requested = new URL(request.url).searchParams.get('provider');
  // No git host (`?provider=none`, or someone with neither account): the
  // classroom gets no organization, so only whether the switch offers Gitlab
  // is read (no call to Gitlab).
  if (requested === 'none' || (!requested && !hasGithubAccount && !hasGitlabAccount)) {
    return {
      requiresGithub: true as const,
      gitMode: 'NATIVE' as const,
      gitlabOffered: await ClassmojiService.classroomCreateOptions.gitlabOffered(authData.userId),
    };
  }
  const gitMode: 'GITHUB' | 'GITLAB' =
    requested === 'gitlab'
      ? 'GITLAB'
      : requested === 'github'
        ? 'GITHUB'
        : fallbackMode({
            has_github: hasGithubAccount,
            has_gitlab: hasGitlabAccount,
          });
  const gitlab = await loadGitLabOptions(authData.userId);
  // The sides this person can create on, for the switch.
  const sides = { github: hasGithubAccount, gitlab: gitlab.enabled };
  if (gitMode === 'GITLAB') {
    // GitLab classrooms import from any class this user owns or teaches,
    // Github or GitLab. Quiz import and the plan follow the same rules as below.
    const [importableClassrooms, subscription] = await Promise.all([
      loadImportableClassrooms(authData.userId),
      ClassmojiService.subscription.getCurrent(authData.userId),
    ]);
    return {
      requiresGithub: true as const,
      gitMode,
      gitlab,
      sides,
      importableClassrooms,
      quizzesOffered: ClassmojiService.entitlement.isQuizRuntimeConfigured(),
      onPro:
        subscription.tier === 'PRO' &&
        ClassmojiService.subscription.isSubscriptionActive(subscription),
    };
  }
  if (!authData.token) return { requiresGithub: true as const, gitMode, gitlab, sides };

  const octokit = GitHubProvider.getUserOctokit(authData.token);

  // Run the two independent GitHub reads in parallel:
  //  - getAuthenticated: revoked-token handling
  //  - syncUserInstallations: reads the user's app installations live from GitHub and
  //    upserts a GitOrganization row for each. This decouples the org dropdown from the
  //    async installation.created webhook, so a just-installed org shows up immediately.
  //    On failure it resolves to null and we fall back to the GraphQL path below.
  const [authResult, initialSync] = await Promise.all([
    octokit.rest.users
      .getAuthenticated()
      .then(res => ({ ok: true as const, data: res.data }))
      .catch((error: unknown) => ({ ok: false as const, error })),
    ClassmojiService.gitOrganization.syncUserInstallations(octokit).catch((error: unknown) => {
      console.error(
        'Error syncing user installations:',
        error instanceof Error ? error.message : error
      );
      return null;
    }),
  ]);

  if (!authResult.ok) {
    const error = authResult.error;
    // If bad credentials, clear revoked token from cache AND database
    if (
      (error as { status?: number })?.status === 401 ||
      (error as { message?: string })?.message?.includes('Bad credentials')
    ) {
      // Only the token GitHub refused: a token refreshed meanwhile is kept.
      await clearRevokedToken(authData.userId, authData.token);
      return redirect('/');
    }
    throw error;
  }
  let syncedInstallations = initialSync;

  const user = await ClassmojiService.user.findById(authData.userId);

  if (!user) {
    return redirect('/registration');
  }

  // Just installed? GitHub redirects here with ?installation_id=… . The
  // /user/installations list is eventually consistent and may not include the
  // brand-new install yet, so resolve it directly by id (immediately consistent)
  // and merge it in — guaranteeing the org shows on first render, no empty flash.
  const installationIdParam = new URL(request.url).searchParams.get('installation_id');
  if (
    installationIdParam &&
    !(syncedInstallations ?? []).some(i => i.github_installation_id === installationIdParam)
  ) {
    try {
      const justInstalled = await ClassmojiService.gitOrganization.syncInstallationById(
        GitHubProvider.getAppOctokit(),
        installationIdParam
      );
      if (justInstalled) {
        syncedInstallations = [...(syncedInstallations ?? []), justInstalled];
      }
    } catch (error: unknown) {
      console.error(
        'Error resolving just-installed installation:',
        error instanceof Error ? error.message : error
      );
    }
  }

  // Determine which GitOrganization rows to show and their avatars.
  // Primary path: the live installation sync above already upserted the rows.
  // Fallback path: if the installations call failed, use the GraphQL admin-org
  // query and the legacy `github_installation_id: { not: null }` filter.
  let providerIds: string[];
  let avatarByProviderId: Map<string, string | null>;
  let useInstalledFilter = false; // fallback keeps the not:null filter

  if (syncedInstallations) {
    providerIds = syncedInstallations.map(i => i.provider_id);
    avatarByProviderId = new Map(syncedInstallations.map(i => [i.provider_id, i.avatar_url]));
  } else {
    let nodes: GithubViewerOrganization[] = [];
    try {
      const organizations = await readViewerOrganizations(octokit);
      nodes = organizations.filter(org => org.viewerCanAdminister && org.databaseId != null);
    } catch (error: unknown) {
      console.error('Error fetching user orgs:', error instanceof Error ? error.message : error);
    }
    providerIds = nodes.map(org => String(org.databaseId));
    avatarByProviderId = new Map(nodes.map(org => [String(org.databaseId), org.avatarUrl]));
    useInstalledFilter = true;
  }

  // Fetch the displayable orgs and the classrooms this user may import FROM in
  // parallel. Import sources are OWNER *or* TEACHER — a teacher may copy a class
  // they teach, minus the API keys (see the strip in action.ts).
  const [gitOrgs, importableClassrooms, subscription] = await Promise.all([
    getPrisma().gitOrganization.findMany({
      where: {
        provider: 'GITHUB',
        provider_id: { in: providerIds },
        ...(useInstalledFilter ? { github_installation_id: { not: null } } : {}),
      },
      // What the org picker shows (id, login, its classrooms), plus the
      // provider id the avatar is looked up by.
      select: {
        id: true,
        login: true,
        provider_id: true,
        classrooms: {
          select: {
            id: true,
            slug: true,
            name: true,
          },
        },
      },
    }),
    loadImportableClassrooms(user.id),
    ClassmojiService.subscription.getCurrent(user.id),
  ]);

  // Quiz import is offered wherever the quiz runtime is configured, on any
  // plan: an import copies quizzes into a class on the Free plan too, where
  // they stay hidden until it is on Pro (decided for #1127). The new classroom
  // is Pro exactly when its creator is (they are its only owner): `onPro` is
  // the same test the classroom resolver applies to each owner's subscription,
  // and off it the wizard says what needs Pro. The action re-decides the quiz
  // copy on the created classroom (`classroomImport.quizzesCopyable`).
  const quizzesOffered = ClassmojiService.entitlement.isQuizRuntimeConfigured();
  const onPro =
    subscription.tier === 'PRO' && ClassmojiService.subscription.isSubscriptionActive(subscription);

  // Enrich gitOrgs with avatar URLs from GitHub. Each org leaves as exactly
  // what the picker reads (GitOrganizationOption).
  const gitOrgsWithAvatars: GitOrganizationOption[] = gitOrgs.map(org => ({
    id: org.id,
    login: org.login,
    avatar_url: avatarByProviderId.get(org.provider_id) ?? null,
    classrooms: org.classrooms,
  }));

  return {
    requiresGithub: false as const,
    gitMode,
    gitlab,
    sides,
    user,
    gitOrgs: gitOrgsWithAvatars,
    importableClassrooms,
    githubAppName: process.env.GITHUB_APP_NAME,
    quizzesOffered,
    onPro,
  };
};

type CreateClassroomData = Extract<Route.ComponentProps['loaderData'], { requiresGithub: false }>;

/** Github / Gitlab: which side the new classroom goes on. */
const ProviderSwitch = ({
  current,
  gitlabOffered,
}: {
  current: 'github' | 'gitlab' | 'none';
  /** This deployment offers Gitlab (`GitLabOptions.enabled`); Github and No git always show. */
  gitlabOffered: boolean;
}) => {
  const navigate = useNavigate();
  // Buttons, not links: the global link color would turn them blue.
  const option = (value: 'github' | 'gitlab' | 'none', label: React.ReactNode) => (
    <button
      type="button"
      aria-pressed={current === value}
      onClick={() => navigate(`/create-classroom?provider=${value}`, { replace: true })}
      className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors cursor-pointer ${
        current === value
          ? 'bg-white dark:bg-neutral-800 text-gray-900 dark:text-gray-100 shadow-sm'
          : 'text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100'
      }`}
    >
      {label}
    </button>
  );
  return (
    <div className="mb-6 inline-flex gap-1 rounded-lg bg-stone-100 dark:bg-neutral-900 p-1">
      {option(
        'github',
        <>
          <GithubOutlined className="text-gray-900 dark:text-gray-100" /> Github
        </>
      )}
      {gitlabOffered &&
        option(
          'gitlab',
          <>
            <GitlabLogo size={14} /> Gitlab
          </>
        )}
      {option('none', 'No git')}
    </div>
  );
};

/**
 * A classroom lives on Github (an org with the Github App) or GitLab (a group
 * with a GitLab connection). Offer whichever this user has connected; someone
 * with both picks with the switch.
 */
const CreateClassroom = ({ loaderData }: Route.ComponentProps) => {
  if (loaderData.gitMode === 'NATIVE') {
    return (
      <NativeClassroomForm
        providerSwitch={<ProviderSwitch current="none" gitlabOffered={loaderData.gitlabOffered} />}
      />
    );
  }
  const isGitLabMode = loaderData.gitMode === 'GITLAB';
  const hasGithub = !isGitLabMode && !loaderData.requiresGithub;
  const hasGitLab = isGitLabMode && loaderData.gitlab.enabled;
  // Github, Gitlab, or a classroom with no git host.
  const providerSwitch = (
    <ProviderSwitch
      current={isGitLabMode ? 'gitlab' : 'github'}
      gitlabOffered={loaderData.gitlab.enabled}
    />
  );

  if (!hasGithub && !hasGitLab) {
    return (
      <div className="max-w-md mx-auto mt-16">
        {providerSwitch}
        <Alert
          type="info"
          showIcon
          title={`Creating a classroom on ${isGitLabMode ? 'Gitlab' : 'Github'} needs that account`}
          description="Connect an account in Settings, or pick No git to create a classroom without repositories."
        />
      </div>
    );
  }

  if (hasGitLab) {
    return (
      <GitLabClassroomForm
        gitlab={loaderData.gitlab}
        importableClassrooms={
          ('importableClassrooms' in loaderData ? loaderData.importableClassrooms : null) ?? []
        }
        quizzesOffered={'quizzesOffered' in loaderData ? Boolean(loaderData.quizzesOffered) : false}
        onPro={'onPro' in loaderData ? Boolean(loaderData.onPro) : false}
        providerSwitch={providerSwitch}
      />
    );
  }
  return (
    <CreateClassroomForm
      loaderData={loaderData as CreateClassroomData}
      providerSwitch={providerSwitch}
    />
  );
};

const CreateClassroomForm = ({
  loaderData,
  providerSwitch,
}: {
  loaderData: CreateClassroomData;
  providerSwitch: React.ReactNode;
}) => {
  const { gitOrgs, importableClassrooms, githubAppName, quizzesOffered, onPro } = loaderData;
  const navigate = useNavigate();
  const { fetcher, notify } = useGlobalFetcher();
  const { message } = App.useApp();
  const { openInstallPopup, isRefreshing } = useGitHubAppInstallPopup(githubAppName);

  // Post-install wait. After an install the org isn't in the DB / GitHub's
  // /user/installations list immediately (provisioning + ~1s list lag), so the
  // loader can return zero orgs. Rather than show a dead "no organizations"
  // state, poll the loader until the org appears.
  //
  // "Just installed" is signalled two ways, covering both entry paths:
  //  - direct redirect: login.callback tags the URL with ?installed=1 (and
  //    GitHub's installation_id / setup_action when present)
  //  - in-app popup: the install hook flips isRefreshing on popup close
  const [searchParams] = useSearchParams();
  const revalidator = useRevalidator();
  const cameFromInstall =
    searchParams.has('installed') ||
    searchParams.has('installation_id') ||
    searchParams.get('setup_action') === 'install';
  const pollCountRef = useRef(0);
  const MAX_INSTALL_POLLS = 8; // ~12s at 1.5s intervals

  // Latch "waiting for org" once an install signal is seen, so a single popup
  // revalidation that loses the race against provisioning keeps polling instead
  // of falling back to the empty state.
  const [waitingForInstall, setWaitingForInstall] = useState(cameFromInstall);
  useEffect(() => {
    if (cameFromInstall || isRefreshing) setWaitingForInstall(true);
  }, [cameFromInstall, isRefreshing]);
  useEffect(() => {
    if (gitOrgs.length > 0) setWaitingForInstall(false); // org arrived — done
  }, [gitOrgs.length]);

  useEffect(() => {
    if (!waitingForInstall) return;
    if (gitOrgs.length > 0) return;
    if (revalidator.state !== 'idle') return; // already revalidating
    if (pollCountRef.current >= MAX_INSTALL_POLLS) {
      setWaitingForInstall(false); // give up gracefully → show install prompt
      return;
    }
    const handle = setTimeout(() => {
      pollCountRef.current += 1;
      revalidator.revalidate();
    }, 1500);
    return () => clearTimeout(handle);
  }, [waitingForInstall, gitOrgs.length, revalidator.state]);

  // Show the loading state (not the "no orgs" alert) while waiting for a
  // freshly-installed org to provision.
  const isWaitingForOrg = gitOrgs.length === 0 && waitingForInstall;

  // React Hook Form - persists values across step changes
  const methods = useForm({
    defaultValues: {
      git_org_id: '',
      name: '',
      slug: '',
      content_repo: '',
    },
  });

  const { watch, trigger, getValues } = methods;
  const formValues = watch();

  // Stepper state
  const [currentStep, setCurrentStep] = useState(0);

  // Import state
  const [importEnabled, setImportEnabled] = useState(false);
  const [sourceClassroomId, setSourceClassroomId] = useState<string | null>(null);
  const [selectedModules, setSelectedModules] = useState(
    new Map<string, { includeQuizzes: boolean }>()
  );
  // Settings/content copy groups. Config + drafts-only content default ON
  // (the point of importing is reuse); the two exceptions are secrets
  // (API keys) and calendar events (dates copy as-is), which are opt-in.
  const [importSelections, setImportSelections] = useState<ImportSelections>({
    grading: true,
    gradeScales: true,
    tokens: true,
    features: true,
    aiConfig: true,
    apiKeys: false,
    calendar: false,
    pages: true,
    slides: true,
    modules: true,
    forms: true,
    duplicateTemplates: true,
  });

  // Navigate to new classroom on success
  useEffect(() => {
    const fetcherData = fetcher!.data as
      | { classroomSlug?: string; activation_warning?: string | null }
      | undefined;
    if (fetcherData?.classroomSlug) {
      if (fetcherData.activation_warning) message.warning(fetcherData.activation_warning, 10);
      navigate(`/admin/${fetcherData.classroomSlug}/dashboard`);
    }
  }, [fetcher!.data, navigate, message]);

  // The last create request, so "Archive X and continue" can send it again.
  const lastSubmission = useRef<Record<string, unknown> | null>(null);
  const archiveAndContinue = (classroomId: string) => {
    if (!lastSubmission.current) return;
    notify(ActionTypes.CREATE_CLASSROOM, 'Creating classroom...');
    // Same cast as the first submit: the typed payload serializes cleanly but is
    // not structurally a React Router `JsonValue`.
    const target = {
      ...lastSubmission.current,
      archiveClassroomId: classroomId,
    } as unknown as Parameters<NonNullable<typeof fetcher>['submit']>[0];
    fetcher!.submit(target, {
      method: 'post',
      action: '/create-classroom',
      encType: 'application/json',
    });
  };

  // Compute slug preview from watched form values
  const slugPreview = formValues.name ? slugify(formValues.name) : '';
  const slugOverride = (formValues as { slug?: string }).slug;
  const effectiveSlug = slugOverride && slugOverride.length > 0 ? slugOverride : slugPreview;

  // Content repo: manual override when set, else `content-{namespace}` where
  // the namespace is the org-prefix-stripped slug (mirrors the server's
  // fallback so the preview always shows what an untouched submit would create).
  const selectedOrgLogin = gitOrgs.find(o => o.id === formValues.git_org_id)?.login ?? '';
  const namespaceSuggestion =
    effectiveSlug && selectedOrgLogin
      ? suggestContentNamespace({ orgLogin: selectedOrgLogin, slug: effectiveSlug })
      : effectiveSlug;
  const contentRepoSuggestion = namespaceSuggestion
    ? defaultContentRepoName(namespaceSuggestion)
    : '';
  const contentRepoOverride = (formValues as { content_repo?: string }).content_repo;
  const effectiveContentRepo =
    contentRepoOverride && contentRepoOverride.length > 0
      ? contentRepoOverride
      : contentRepoSuggestion;

  // Debounced availability check (shared with StepBasicInfo via props)
  const availabilityFetcher = useFetcher<{
    slug_available: boolean;
    slug_suggestion?: string;
  }>();
  const lastQueriedRef = useRef<string>('');
  useEffect(() => {
    if (!formValues.git_org_id || !effectiveSlug) return;
    const key = `${formValues.git_org_id}::${effectiveSlug}`;
    if (lastQueriedRef.current === key) return;
    const handle = setTimeout(() => {
      lastQueriedRef.current = key;
      const params = new URLSearchParams({
        git_org_id: formValues.git_org_id,
        slug: effectiveSlug,
      });
      availabilityFetcher.load(`/api/classrooms/availability?${params.toString()}`);
    }, 300);
    return () => clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formValues.git_org_id, effectiveSlug]);

  const slugIsTaken =
    !!availabilityFetcher.data &&
    availabilityFetcher.data.slug_available === false &&
    availabilityFetcher.state === 'idle';

  const handleNext = async () => {
    if (currentStep === 0) {
      const isValid = await trigger(['git_org_id', 'name']);
      if (isValid && !slugIsTaken) {
        setCurrentStep(1);
      }
    } else if (currentStep === 1) {
      setCurrentStep(2);
    }
  };

  const handlePrev = () => {
    setCurrentStep(prev => Math.max(0, prev - 1));
  };

  const handleSubmit = async () => {
    const values = getValues();

    // Build import config if applicable
    let importConfig = null;
    const anySelection = selectedModules.size > 0 || Object.values(importSelections).some(Boolean);
    if (importEnabled && sourceClassroomId && anySelection) {
      const { pages, slides, modules, forms, duplicateTemplates, ...config } = importSelections;
      importConfig = {
        sourceClassroomId,
        repositories: Array.from(selectedModules.entries()).map(([id, cfg]) => ({
          id,
          includeQuizzes: cfg.includeQuizzes || false,
        })),
        config,
        content: { pages, slides, modules, forms, duplicateTemplates },
      };
    }

    notify(ActionTypes.CREATE_CLASSROOM, 'Creating classroom...');

    const submission = {
      ...values,
      slug: effectiveSlug,
      content_repo: effectiveContentRepo,
      importConfig,
      // The creator's browser zone seeds the course time zone (validated on
      // the server; editable later in General settings).
      timezone: browserTimeZone(),
    };
    lastSubmission.current = submission;
    fetcher!.submit(submission, {
      method: 'post',
      action: '/create-classroom',
      encType: 'application/json',
    });
  };

  const sourceClassroom = importableClassrooms.find(c => c.id === sourceClassroomId);

  return (
    <div className="max-w-2xl mx-auto">
      <ActiveClassLimitModal
        data={fetcher!.data as ActiveClassLimitData | undefined}
        onArchiveAndContinue={archiveAndContinue}
      />
      <h1 className="text-xl font-semibold mb-6 dark:text-gray-100">Create New Classroom</h1>
      {providerSwitch}

      {gitOrgs.length === 0 ? (
        isWaitingForOrg ? (
          // A just-installed org is still being provisioned/synced. Show a loading
          // state (and keep polling) rather than the misleading "no organizations"
          // message right after installing.
          <div className="flex flex-col items-center justify-center py-16 text-center">
            <Spin />
            <div className="mt-4 text-gray-500">Setting up your organization…</div>
          </div>
        ) : (
          <Alert
            type="warning"
            title="No Github Organizations Available"
            description={
              <div>
                <p className="mb-4">
                  You need to install the Classmoji Github App on a Github organization before you
                  can create a classroom.
                </p>
                <Button
                  type="link"
                  onClick={openInstallPopup}
                  loading={isRefreshing}
                  className="p-0"
                >
                  Install Github App on an Organization
                </Button>
              </div>
            }
          />
        )
      ) : (
        <Card>
          <Steps current={currentStep} items={STEPS} style={{ marginBottom: 24 }} size="small" />

          <FormProvider {...methods}>
            {currentStep === 0 && (
              <StepBasicInfo
                gitOrgs={gitOrgs}
                slugPreview={slugPreview}
                githubAppName={githubAppName}
                availability={availabilityFetcher.data}
                availabilityLoading={availabilityFetcher.state !== 'idle'}
                selectedOrgLogin={selectedOrgLogin}
                contentRepoSuggestion={contentRepoSuggestion}
                effectiveContentRepo={effectiveContentRepo}
              />
            )}

            {currentStep === 1 && (
              <StepImportModules
                importableClassrooms={importableClassrooms}
                importEnabled={importEnabled}
                setImportEnabled={setImportEnabled}
                sourceClassroomId={sourceClassroomId}
                setSourceClassroomId={setSourceClassroomId}
                selectedModules={selectedModules}
                setSelectedModules={setSelectedModules}
                importSelections={importSelections}
                setImportSelections={setImportSelections}
                quizzesOffered={quizzesOffered}
                onPro={onPro}
              />
            )}

            {currentStep === 2 && (
              <StepReview
                formValues={formValues}
                gitOrgs={gitOrgs}
                slugPreview={effectiveSlug}
                contentRepoName={selectedOrgLogin ? effectiveContentRepo : null}
                importEnabled={importEnabled}
                sourceClassroom={sourceClassroom}
                selectedModules={selectedModules}
                importSelections={importSelections}
                quizzesOffered={quizzesOffered}
                onPro={onPro}
              />
            )}

            <div className="flex justify-between mt-8">
              <div>{currentStep > 0 && <Button onClick={handlePrev}>Previous</Button>}</div>
              <div className="flex gap-3">
                {currentStep === 0 && (
                  <Button onClick={() => navigate('/select-organization')}>Cancel</Button>
                )}
                {currentStep < 2 ? (
                  <Button
                    type="primary"
                    onClick={handleNext}
                    disabled={currentStep === 0 && slugIsTaken}
                  >
                    Next
                  </Button>
                ) : (
                  <Button
                    type="primary"
                    onClick={handleSubmit}
                    loading={fetcher!.state === 'submitting'}
                  >
                    Create Classroom
                  </Button>
                )}
              </div>
            </div>
          </FormProvider>
        </Card>
      )}

      {gitOrgs.length > 0 && (
        <div className="mt-6 text-center">
          <Button type="link" onClick={openInstallPopup} loading={isRefreshing} className="text-sm">
            Install Github App on another organization
          </Button>
        </div>
      )}
    </div>
  );
};

export { action } from './action';

export default CreateClassroom;
