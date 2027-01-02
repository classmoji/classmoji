import { useEffect, useMemo, useState } from 'react';
import { Pill } from '@classmoji/ui-components';
import { useGitWeb } from '~/hooks/useGitWeb';
import { FeedbackPlacePicker } from './SubmissionFeedback';
import { useFetcher } from 'react-router';
import { Button, DatePicker, Drawer, Form, Input, InputNumber, Radio, Select, Spin } from 'antd';
import WithAddon from '~/components/ui/inputs/WithAddon';
import SectionRule from '~/components/ui/display/SectionRule';
import SegmentedControl from '~/components/ui/SegmentedControl';
import TextLink from '~/components/ui/links/TextLink';
import { IconAlertTriangle, IconArrowRight } from '@tabler/icons-react';
import dayjs, { type Dayjs } from 'dayjs';
import { useDebounce } from '@uidotdev/usehooks';
import {
  DEFAULT_FEEDBACK_PLACE,
  isFeedbackPlace,
  isOfferedFeedbackPlace,
  studentsWithoutGit,
  titleToIdentifier,
  type FeedbackPlace,
} from '@classmoji/utils';
import useStore from '~/store';

import { type AssignmentRowData } from './AssignmentsTable';
import { groupTemplateOptions, type TemplateRepository } from '~/utils/templateSearch';

/**
 * The kinds this modal creates and edits. Not QUIZ: a quiz and its assignment
 * are made and edited together in the quiz form.
 */
/** SUBMISSION: a hand-in, text and/or files handed in to Classmoji (no target). */
export type AssignmentKind = 'REPO' | 'FORM' | 'SUBMISSION';
export type SubmissionMode = 'ISSUE' | 'REPO';

export interface AssignmentFormModalProps {
  open: boolean;
  onClose: () => void;
  classSlug: string;
  /** Preselects (and locks) the module when opened from a module page. */
  moduleId?: string;
  modules: Array<{ id: string; title: string }>;
  /** Every repository in the classroom: a REPO assignment may submit through any of them. */
  repositories: Array<{
    id: string;
    title: string;
    slug?: string | null;
    type?: string | null;
    is_published: boolean;
  }>;
  forms: Array<{ id: string; title: string; status: string }>;
  /** Pages / slide decks the assignment can link as its resources. */
  pages?: Array<{ id: string; title: string | null; is_draft?: boolean }>;
  slides?: Array<{ id: string; title: string | null }>;
  /** Form ids already bound to another assignment (each may bind once). */
  boundFormIds: Set<string>;
  /** Editing an existing assignment; null creates a new one. */
  assignment: AssignmentRowData | null;
  /** Fix the kind on create (the caller already asked which kind). */
  presetKind?: AssignmentKind;
  /** Preselect the repository for a new REPO assignment (an issue in that repo). */
  presetRepositoryId?: string;
  /** Team tags in this classroom, for an instructor-assigned team assignment. */
  tags?: { id: string; name: string }[];
}

/** Where a new REPO assignment's repository comes from. */
type RepoSource = 'new' | 'existing';

/** How teams are filled for a team assignment. */
type TeamFormation = 'INSTRUCTOR' | 'SELF_FORMED';

/**
 * Who a repository is cut for. Two cards rather than a switch: "individual" is
 * a real choice here, not the absence of one. antd hands `value`/`onChange` in.
 */
const WhoSubmits = ({
  value,
  onChange,
  teamDisabledReason,
  repoWord = 'repository',
}: {
  value?: boolean;
  onChange?: (next: boolean) => void;
  /** When set, "Each team" can't be picked, and this says why. */
  teamDisabledReason?: string;
  /** "repository" (Github) or "project" (Gitlab). */
  repoWord?: string;
}) => (
  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
    {[
      { v: false, title: 'Each student', hint: `one ${repoWord} per person` },
      { v: true, title: 'Each team', hint: teamDisabledReason ?? `one ${repoWord} per team` },
    ].map(option => {
      const selected = !!value === option.v;
      const disabled = option.v && !!teamDisabledReason;
      return (
        <label
          key={String(option.v)}
          className={`flex flex-col gap-1 rounded-xl border px-4 py-3 transition-colors ${
            disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'
          } ${
            selected
              ? 'border-[#D97757] bg-[#FDF1EC] dark:border-amber-700 dark:bg-amber-900/20'
              : 'border-line bg-panel hover:border-[#E0A98F] dark:hover:border-amber-700'
          }`}
        >
          <span className="flex items-center gap-2">
            <input
              type="radio"
              name="assignment-who-submits"
              checked={selected}
              disabled={disabled}
              onChange={() => onChange?.(option.v)}
              className="h-4 w-4 accent-[#D97757] dark:accent-amber-500"
            />
            <span
              className={`text-sm font-semibold ${
                selected ? 'text-[#8F3F20] dark:text-amber-200' : 'text-ink-1'
              }`}
            >
              {option.title}
            </span>
          </span>
          <span className="pl-6 text-xs text-ink-3">{option.hint}</span>
        </label>
      );
    })}
  </div>
);

/** A numbered rule between groups of fields, so the form reads as a sequence. */
const Section = ({
  n,
  title,
  className = '',
}: {
  n: number;
  title: string;
  className?: string;
}) => <SectionRule step={n} title={title} className={`mb-4 ${className}`} />;

// Same endpoint as the Repositories form: the classroom org's repos (public and
// private) first, then public templates anywhere, searched with the
// installation token.
const searchTemplates = async (query: string, classSlug: string): Promise<TemplateRepository[]> => {
  try {
    const params = new URLSearchParams({ classroomSlug: classSlug, q: query });
    const response = await fetch(`/api/github-repos?${params.toString()}`);
    if (!response.ok) return [];
    const data = (await response.json()) as TemplateRepository[] | { error: string };
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
};

interface FormValues {
  module_id?: string;
  type: AssignmentKind;
  submission_mode: SubmissionMode;
  target_id?: string;
  repo_source: RepoSource;
  repo_name?: string;
  template?: string;
  is_team: boolean;
  team_formation_mode: TeamFormation;
  max_team_size?: number | null;
  tag_id?: string;
  title: string;
  weight: number;
  release_at: Dayjs | null;
  student_deadline: Dayjs | null;
  grader_deadline: Dayjs | null;
  /** Empty = the classroom's default price. */
  tokens_per_hour: number | null;
  description: string;
  page_ids: string[];
  slide_ids: string[];
  /**
   * Which of `page_ids` is pinned as the instructions page. Blank only when
   * no page is linked at all — the field defaults to the first linked page
   * otherwise (see the effect that keeps it in sync), so there is one way to
   * get that default, not two.
   */
  instructions_page_id?: string;
}

const toIso = (value: Dayjs | null | undefined) => (value ? value.toISOString() : null);

// A stable identity for `Form.useWatch('page_ids', form) ?? EMPTY_IDS`, so the
// "Instructions page" clearing effect below it doesn't re-run every render.
const EMPTY_IDS: string[] = [];

/**
 * Create / edit one assignment. Pick how students submit (a repository or a
 * form; a quiz is made in the quiz form). A repository can be created on the spot from a template,
 * named after the assignment title, or picked from the ones the class already
 * has. Kind and target are fixed once created; everything else is editable.
 * Posts to the class-level assignments action.
 */
const AssignmentFormModal = ({
  open,
  onClose,
  classSlug,
  moduleId,
  modules,
  repositories,
  forms,
  pages = [],
  slides = [],
  boundFormIds,
  assignment,
  presetKind,
  presetRepositoryId,
  tags = [],
}: AssignmentFormModalProps) => {
  // Github org or GitLab group: some options aren't on GitLab yet.
  const web = useGitWeb();
  const terms = web.terms;
  const fetcher = useFetcher<{ success?: string; error?: string }>();
  // Tag creation has its own fetcher so it never collides with the form submit.
  const tagFetcher = useFetcher<{ tag?: { id: string; name: string }; error?: string }>();
  const [newTagName, setNewTagName] = useState('');
  const [createdTags, setCreatedTags] = useState<{ id: string; name: string }[]>([]);
  const creatingTag = tagFetcher.state !== 'idle';
  const [form] = Form.useForm<FormValues>();
  // The price an assignment without its own pays: Settings > Extension.
  const classroomTokensPerHour = useStore(
    state => state.classroom?.settings?.default_tokens_per_hour ?? 0
  );
  const noRepos = useStore(state => studentsWithoutGit(state.classroom));
  const [kind, setKind] = useState<AssignmentKind>('REPO');
  const [mode, setMode] = useState<SubmissionMode>('REPO');
  // Hand-in only: the free-text "description" field becomes a supplementary
  // note once a page is linked (see linkedPageIds below), collapsed by
  // default unless it already holds text.
  const [showSubmissionNotes, setShowSubmissionNotes] = useState(false);
  // Where feedback goes (REPO only). Null while editing an assignment whose
  // place this screen was not given: nothing is selected, and nothing is sent
  // unless one is picked.
  const [feedbackPlace, setFeedbackPlace] = useState<FeedbackPlace | null>(DEFAULT_FEEDBACK_PLACE);
  const initialFeedbackPlace = isFeedbackPlace(assignment?.feedback_place)
    ? assignment.feedback_place
    : null;
  const isEdit = !!assignment;
  // The mode is frozen once any student has a submission row: flipping it
  // would strand issues already opened, or rows that expect none.
  const modeLocked = isEdit && (assignment?._count?.git_repo_assignments ?? 0) > 0;
  const busy = fetcher.state !== 'idle';

  // New REPO assignment: a fresh repository from a template (the default), or
  // one the class already has. The title names the repository, so each
  // student's copy is `<title-slug>-<login>`.
  const [repoSource, setRepoSource] = useState<RepoSource>('new');
  const title = Form.useWatch('title', form) ?? '';
  const repoName = Form.useWatch('repo_name', form) ?? '';
  // Push mode: the repository IS the assignment, so it takes the assignment's
  // name and the field never shows. Issue mode: the repository is a container
  // many assignments open issues in, so it is named deliberately, once.
  const namesItsOwnRepo = mode === 'ISSUE';
  const repoSlug = titleToIdentifier((namesItsOwnRepo ? repoName : title) || '') || 'repo-name';
  // Team config for a repository created here. Provisioning is per-repository,
  // so this decides whether each copy belongs to a student or to a team.
  const isTeam = Form.useWatch('is_team', form) ?? false;
  const teamFormation = (Form.useWatch('team_formation_mode', form) ??
    'INSTRUCTOR') as TeamFormation;
  // Which pages are currently selected in "Linked pages" — "Instructions
  // page" can only name one of them.
  const linkedPageIds = Form.useWatch('page_ids', form) ?? EMPTY_IDS;
  // The picked instructions page, if it's still a draft — nudges the teacher
  // to publish it before students rely on this assignment for it.
  const instructionsPageId = Form.useWatch('instructions_page_id', form) as string | undefined;
  const instructionsPageIsDraft = Boolean(
    instructionsPageId && pages.find(p => p.id === instructionsPageId)?.is_draft
  );
  // Tags the classroom already had, plus any made here without leaving the form.
  const allTags = useMemo(
    () => [...tags, ...createdTags.filter(c => !tags.some(t => t.id === c.id))],
    [tags, createdTags]
  );
  const createTag = () => {
    const name = newTagName.trim();
    if (!name) return;
    tagFetcher.submit(
      { name },
      {
        method: 'post',
        action: `/admin/${classSlug}/assignments?/createTag`,
        encType: 'application/json',
      }
    );
  };

  // The team tag picker, shared by a team repository and a team file upload.
  const teamTagSelect = (
    <Select
      showSearch={{ optionFilterProp: 'label' }}
      placeholder="Choose a team tag…"
      options={allTags.map(t => ({ value: t.id, label: t.name }))}
      notFoundContent={
        <span className="text-sm text-ink-3">No team tags yet — type one below.</span>
      }
      // Tags are made here rather than in settings: the moment
      // you need one is the moment you are asked for it.
      popupRender={menu => (
        <>
          {menu}
          <div className="flex items-center gap-2 border-t border-line px-2 py-2">
            <Input
              size="small"
              value={newTagName}
              placeholder="New tag name"
              aria-label="New team tag name"
              disabled={creatingTag}
              onChange={e => setNewTagName(e.target.value)}
              onKeyDown={e => {
                // Enter makes the tag rather than submitting the
                // assignment; Escape leaves the field alone.
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.stopPropagation();
                  createTag();
                }
              }}
            />
            <Button
              size="small"
              type="primary"
              loading={creatingTag}
              disabled={!newTagName.trim()}
              onClick={createTag}
            >
              Add
            </Button>
          </div>
        </>
      )}
    />
  );

  const isRepoCreate = kind === 'REPO' && !isEdit;
  // Each copy's name, shown under the field it is built from: the title in
  // push mode, the repository name in issue mode. Never near the template,
  // which plays no part in it.
  const showsRepoName = isRepoCreate && repoSource === 'new';
  const repoNamePreview = showsRepoName ? (
    <div className="mt-2 flex w-fit flex-wrap items-center gap-2 rounded-lg bg-page-over px-3 py-2">
      <IconArrowRight size={14} className="text-ink-3" aria-hidden />
      <span className="text-sm text-ink-3">{isTeam ? 'Each team gets' : 'Each student gets'}</span>
      <code className="rounded-md bg-chip-neutral-bg-strong px-2 py-0.5 text-sm text-ink-1">
        {repoSlug}-&lt;
        {isTeam ? 'team' : web.isGitLab ? 'gitlab-username' : 'github-login'}&gt;
      </code>
    </div>
  ) : undefined;
  // Sections in order. A new REPO assignment: who submits, what counts as
  // submitting, where the code lives, grading, where feedback goes, content.
  // Editing one drops "who submits"; a form has its source, grading, content.
  // A hand-in has no source to pick: grading comes first.
  const gradingStep = isRepoCreate
    ? 4
    : kind === 'REPO'
      ? 3
      : kind === 'SUBMISSION'
        ? isEdit
          ? 1
          : 2
        : 2;
  // Opened from a module card, so the module is already settled: it rides in
  // the header as context instead of taking a field.
  const knownModule = moduleId ? modules.find(m => m.id === moduleId) : undefined;
  const [templateQuery, setTemplateQuery] = useState('');
  const [templateOptions, setTemplateOptions] = useState<TemplateRepository[]>([]);
  const [templateLoading, setTemplateLoading] = useState(false);
  const debouncedTemplateQuery = useDebounce(templateQuery, 400);
  useEffect(() => {
    if (debouncedTemplateQuery.trim().length < 2) {
      setTemplateOptions([]);
      return;
    }
    let cancelled = false;
    setTemplateLoading(true);
    searchTemplates(debouncedTemplateQuery.trim(), classSlug).then(result => {
      if (cancelled) return;
      setTemplateOptions(result);
      setTemplateLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [debouncedTemplateQuery, classSlug]);

  // Reset the form each time the modal opens for a different target.
  useEffect(() => {
    if (!open) return;
    // No repositories where students need no git account: a new assignment is a hand-in.
    const nextKind =
      (assignment?.type as AssignmentKind) ?? presetKind ?? (noRepos ? 'SUBMISSION' : 'REPO');
    setKind(nextKind);
    // New assignments default to "a push is the submission"; existing ones
    // keep whatever they were created with.
    const nextMode: SubmissionMode = assignment?.submission_mode === 'ISSUE' ? 'ISSUE' : 'REPO';
    setMode(assignment ? nextMode : 'REPO');
    setFeedbackPlace(
      assignment
        ? isFeedbackPlace(assignment.feedback_place)
          ? assignment.feedback_place
          : null
        : DEFAULT_FEEDBACK_PLACE
    );
    // Opened from a repository row: that repository is the target.
    const nextSource: RepoSource = presetRepositoryId ? 'existing' : 'new';
    setRepoSource(nextSource);
    setTemplateQuery('');
    setShowSubmissionNotes(Boolean(assignment?.type === 'SUBMISSION' && assignment?.description));
    form.setFieldsValue({
      repo_source: nextSource,
      repo_name: assignment?.title ?? '',
      template: undefined,
      is_team: false,
      team_formation_mode: 'INSTRUCTOR',
      max_team_size: undefined,
      tag_id: undefined,
      // A module card hands its assignments over without the module relation.
      module_id: assignment?.module?.id ?? moduleId,
      type: nextKind,
      submission_mode: assignment ? nextMode : 'REPO',
      target_id:
        assignment?.repository?.id ??
        assignment?.form?.id ??
        (nextKind === 'REPO' ? presetRepositoryId : undefined),
      title: assignment?.title ?? '',
      weight: assignment?.weight ?? 100,
      release_at: assignment?.release_at ? dayjs(assignment.release_at) : null,
      student_deadline: assignment?.student_deadline ? dayjs(assignment.student_deadline) : null,
      grader_deadline: assignment?.grader_deadline ? dayjs(assignment.grader_deadline) : null,
      tokens_per_hour: assignment?.tokens_per_hour ?? null,
      description: assignment?.description ?? '',
      page_ids: assignment?.pages?.map(l => l.page.id) ?? [],
      slide_ids: assignment?.slides?.map(l => l.slide.id) ?? [],
      // A pinned link sorts below the column default (0) — see
      // assignment.service's pinInstructionsPage. At most one.
      instructions_page_id: assignment?.pages?.find(l => l.order < 0)?.page.id,
    });
  }, [open, assignment, moduleId, form, presetKind, presetRepositoryId, noRepos]);

  // Seed the repository name from the title while it is untouched, so the
  // common case needs no typing but the two can still diverge.
  useEffect(() => {
    if (!open || isEdit || namesItsOwnRepo) return;
    form.setFieldValue('repo_name', title);
  }, [title, open, isEdit, namesItsOwnRepo, form]);

  // "Instructions page" always names one of "Linked pages" (never blank, so
  // there is exactly one way to get the default — picked for you, not left
  // unset): whenever the current pick is no longer linked (it was just
  // removed, or there never was one), default to the first linked page. A
  // pick still in "Linked pages" is left alone, so a teacher's own choice
  // sticks across further additions. Empties out only when nothing is linked.
  useEffect(() => {
    const current = form.getFieldValue('instructions_page_id') as string | undefined;
    if (current && linkedPageIds.includes(current)) return;
    form.setFieldValue('instructions_page_id', linkedPageIds[0]);
  }, [linkedPageIds, form]);

  // A tag made here is selected straight away, so the flow never breaks to go
  // and configure one.
  useEffect(() => {
    if (tagFetcher.state !== 'idle') return;
    const created = tagFetcher.data?.tag;
    if (!created) return;
    setCreatedTags(prev => (prev.some(t => t.id === created.id) ? prev : [...prev, created]));
    form.setFieldValue('tag_id', created.id);
    setNewTagName('');
  }, [tagFetcher.state, tagFetcher.data, form]);

  // Close once a submit settles successfully.
  useEffect(() => {
    if (fetcher.state === 'idle' && fetcher.data?.success && open) onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher.state, fetcher.data]);

  const targetOptions = useMemo(() => {
    switch (kind) {
      case 'REPO':
        // Provisioning cuts one repo per student or per team from the
        // repository's own type, so a team assignment cannot submit through an
        // individual repository and vice versa. The one already attached stays
        // listed, so editing an assignment never loses its target.
        return repositories
          .filter(
            r =>
              !r.type ||
              r.id === assignment?.repository?.id ||
              r.type === (isTeam ? 'GROUP' : 'INDIVIDUAL')
          )
          .map(r => {
            const name = r.slug || titleToIdentifier(r.title);
            return {
              value: r.id,
              label: r.is_published ? name : `${name} · draft`,
            };
          });
      case 'FORM':
        return forms
          .filter(f => !boundFormIds.has(f.id) || f.id === assignment?.form?.id)
          .map(f => ({ value: f.id, label: `${f.title} · ${f.status.toLowerCase()}` }));
      default:
        return [];
    }
  }, [kind, isTeam, repositories, forms, boundFormIds, assignment]);

  const newRepositoryHref = `/admin/${classSlug}/repos/form`;
  const emptyTargetHint = {
    REPO: (
      <>
        No {isTeam ? 'team' : 'individual'} {terms.repos} yet.{' '}
        <TextLink href={newRepositoryHref} target="_blank" rel="noreferrer" important>
          New {terms.repo}
        </TextLink>
      </>
    ),
    FORM: 'No forms to bind. Create one in the forms app first.',
    SUBMISSION: null,
  }[kind];

  const submit = async () => {
    const values = await form.validateFields();
    const payload: Record<string, unknown> = {
      title: values.title,
      weight: values.weight,
      // The checkbox is gone from the form; an existing value must survive an edit.
      is_extra_credit: assignment?.is_extra_credit ?? false,
      release_at: toIso(values.release_at),
      student_deadline: toIso(values.student_deadline),
      grader_deadline: toIso(values.grader_deadline),
      // Empty follows the classroom's price; a number (0 = none) is this one's own.
      tokens_per_hour: values.tokens_per_hour ?? null,
      description: values.description ?? '',
      page_ids: values.page_ids ?? [],
      slide_ids: values.slide_ids ?? [],
      instructions_page_id: values.instructions_page_id ?? null,
    };
    if (isEdit) {
      payload.id = assignment!.id;
      if (kind === 'REPO' && !modeLocked) payload.submission_mode = mode;
      // A place this form cannot offer (one set elsewhere) is kept by not
      // sending it back unchanged.
      if (
        kind === 'REPO' &&
        feedbackPlace !== null &&
        (feedbackPlace !== initialFeedbackPlace || isOfferedFeedbackPlace(feedbackPlace))
      ) {
        payload.feedback_place = feedbackPlace;
      }
    } else {
      payload.submission_mode = kind === 'REPO' ? mode : 'ISSUE';
      if (kind === 'REPO' && feedbackPlace !== null) payload.feedback_place = feedbackPlace;
      // validateFields only returns rendered fields; when the module picker
      // is hidden the module comes from the page that opened the modal.
      payload.module_id = values.module_id ?? moduleId;
      payload.type = kind;
      // A new repository is created by the action, named after the title.
      const newRepo = kind === 'REPO' && repoSource === 'new';
      payload.repository_id = kind === 'REPO' && !newRepo ? values.target_id : null;
      payload.template = newRepo ? values.template : undefined;
      payload.repo_name = newRepo && mode === 'ISSUE' ? values.repo_name : undefined;
      // The action creates the repository, so team config rides along with it.
      if (newRepo && values.is_team) {
        payload.repository_type = 'GROUP';
        payload.team_formation_mode = values.team_formation_mode;
        payload.max_team_size = values.max_team_size ?? null;
        payload.tag_id = values.team_formation_mode === 'INSTRUCTOR' ? values.tag_id : null;
      }
      payload.quiz_id = null;
      payload.form_id = kind === 'FORM' ? values.target_id : null;
      // A team file upload: the tag's teams submit together.
      payload.team_tag_id = kind === 'SUBMISSION' && values.is_team ? values.tag_id : null;
    }
    fetcher.submit(JSON.stringify(payload), {
      method: 'post',
      action: `/admin/${classSlug}/assignments?/${isEdit ? 'update' : 'create'}`,
      encType: 'application/json',
    });
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      placement="right"
      size="min(100vw, 720px)"
      destroyOnHidden
      mask={{ closable: !busy }}
      title={
        <span className="flex items-center gap-2.5">
          <span>{isEdit ? `Edit assignment: ${assignment?.title}` : 'New assignment'}</span>
          {knownModule && <Pill hue="neutral">{knownModule.title}</Pill>}
        </span>
      }
      footer={
        <div className="flex justify-end gap-2 py-1">
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="primary" onClick={submit} loading={busy}>
            {isEdit ? 'Save' : 'Create'}
          </Button>
        </div>
      }
    >
      {(fetcher.data?.error || tagFetcher.data?.error) && (
        <div className="mb-3 text-sm text-rose-600 dark:text-rose-400">
          {fetcher.data?.error ?? tagFetcher.data?.error}
        </div>
      )}
      <Form form={form} layout="vertical" className="mt-2">
        {/* Only a question when the caller has not already answered it (as
            "Add item" does, one kind per menu entry). Nothing to pick when
            the classroom has no repos either: every new assignment is then
            a hand-in. */}
        {!isEdit && !noRepos && !presetKind && (
          <Form.Item label="Kind" className="mb-5">
            <SegmentedControl
              variant="toggle"
              activeKey={kind}
              onChange={next => {
                setKind(next);
                // Fields the old kind owned don't carry meaning for the new
                // one — cleared so a stale value never reaches the create.
                setRepoSource('new');
                setMode('REPO');
                setFeedbackPlace(DEFAULT_FEEDBACK_PLACE);
                setShowSubmissionNotes(false);
                form.setFieldsValue({
                  type: next,
                  target_id: undefined,
                  template: undefined,
                  repo_source: 'new',
                  is_team: false,
                  team_formation_mode: 'INSTRUCTOR',
                  max_team_size: undefined,
                  tag_id: undefined,
                  submission_mode: 'REPO',
                });
              }}
              items={[
                { key: 'REPO', label: terms.Repo },
                { key: 'SUBMISSION', label: 'File upload' },
                { key: 'FORM', label: 'Form' },
              ]}
            />
          </Form.Item>
        )}

        <Form.Item
          name="title"
          label="Assignment title"
          rules={[{ required: true, message: 'Enter a title' }]}
          extra={namesItsOwnRepo ? undefined : repoNamePreview}
        >
          <Input placeholder="Lab 3: Linked lists" />
        </Form.Item>

        {!moduleId && (
          <Form.Item
            name="module_id"
            label="Module"
            rules={[{ required: true, message: 'Choose a module' }]}
          >
            <Select
              showSearch={{ optionFilterProp: 'label' }}
              placeholder="Choose a module"
              disabled={isEdit}
              options={modules.map(m => ({ value: m.id, label: m.title }))}
            />
          </Form.Item>
        )}

        {kind === 'REPO' && !isEdit && (
          <>
            <Section n={1} title="Who submits" className="mt-5" />

            <Form.Item name="is_team" className="mb-5">
              <WhoSubmits
                repoWord={terms.repo}
                teamDisabledReason={undefined}
                onChange={next => {
                  form.setFieldValue('is_team', next);
                  if (!next) form.setFieldValue('tag_id', undefined);
                  // The repository picker is filtered by this, so a target
                  // chosen under the old answer would now be the wrong kind.
                  form.setFieldValue('target_id', undefined);
                }}
              />
            </Form.Item>

            {isTeam && repoSource === 'new' && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-x-4 rounded-xl border border-[#F0E3DB] dark:border-amber-800/40 bg-[#FDF7F4] dark:bg-amber-900/10 px-4 pt-4 pb-1 mb-6">
                <Form.Item name="team_formation_mode" label="Team formation">
                  <Select
                    options={[
                      { value: 'INSTRUCTOR', label: 'Instructor assigned' },
                      { value: 'SELF_FORMED', label: 'Student self-formed' },
                    ]}
                  />
                </Form.Item>

                <Form.Item name="max_team_size" label="Max team size">
                  <InputNumber min={2} style={{ width: '100%' }} placeholder="e.g. 4" />
                </Form.Item>

                {teamFormation === 'INSTRUCTOR' && (
                  <Form.Item
                    name="tag_id"
                    label="Team tag"
                    className="md:col-span-2"
                    rules={[
                      {
                        required: true,
                        message: `Pick the tag whose teams get a repo`,
                      },
                    ]}
                    extra={`Every team carrying this tag gets one ${terms.repo}.`}
                  >
                    {teamTagSelect}
                  </Form.Item>
                )}
              </div>
            )}

            {isTeam && repoSource === 'existing' && (
              <div className="-mt-2 mb-6 text-sm text-ink-3">
                Team formation comes from the {terms.repo} you pick below.
              </div>
            )}
          </>
        )}

        {kind === 'SUBMISSION' && !isEdit && (
          <>
            <Section n={1} title="Who submits" className="mt-5" />
            <Form.Item name="is_team" className="mb-5">
              <WhoSubmits
                repoWord="submission"
                onChange={next => {
                  form.setFieldValue('is_team', next);
                  if (!next) form.setFieldValue('tag_id', undefined);
                }}
              />
            </Form.Item>
            {isTeam && (
              <Form.Item
                name="tag_id"
                label="Team tag"
                className="mb-8"
                rules={[{ required: true, message: 'Pick the tag whose teams submit together' }]}
                extra="Each team with this tag submits once, and its members share the grade. This can't be changed later."
              >
                {teamTagSelect}
              </Form.Item>
            )}
          </>
        )}

        {kind === 'SUBMISSION' && isEdit && assignment?.team_tag_id && (
          <p className="mt-4 mb-2 text-sm text-ink-3">
            Team assignment: the teams tagged “
            {allTags.find(t => t.id === assignment.team_tag_id)?.name ?? 'a deleted tag'}” submit
            together.
          </p>
        )}

        {kind === 'REPO' && (
          <Section n={isEdit ? 1 : 2} title="What counts as submitting" className="mt-2" />
        )}

        {kind === 'REPO' && (
          <Form.Item
            name="submission_mode"
            label="Submission"
            extra={
              modeLocked
                ? 'Fixed: students already have submission rows for this assignment.'
                : undefined
            }
          >
            <Radio.Group
              disabled={modeLocked}
              onChange={e => {
                const next = e.target.value as SubmissionMode;
                setMode(next);
                // Feedback on the issue needs an issue to submit by.
                if (next !== 'ISSUE' && feedbackPlace === 'ISSUE') setFeedbackPlace('IN_APP');
              }}
              className="flex flex-col gap-1"
            >
              <Radio value="REPO">
                Push to the {terms.repo}{' '}
                <span className="text-ink-3">
                  — the last push before the deadline is the submission
                </span>
              </Radio>
              <Radio value="ISSUE">
                Close {`a ${web.label} issue`}{' '}
                <span className="text-ink-3">— Classmoji opens one in each student repo</span>
              </Radio>
            </Radio.Group>
          </Form.Item>
        )}

        {kind !== 'SUBMISSION' && (
          <Section
            n={kind === 'REPO' ? (isEdit ? 2 : 3) : 1}
            title={kind === 'REPO' ? 'Where the code lives' : 'Source'}
            className="mt-2"
          />
        )}

        {kind === 'REPO' && !isEdit && (
          <Form.Item name="repo_source" label="Where it comes from">
            <Radio.Group
              onChange={e => {
                setRepoSource(e.target.value as RepoSource);
                form.setFieldValue('target_id', undefined);
                form.setFieldValue('template', undefined);
              }}
              className="flex flex-col gap-1"
            >
              <Radio value="new">
                New {terms.repo} from a template{' '}
                <span className="text-ink-3">— starter code students get a copy of</span>
              </Radio>
              <Radio value="existing">
                Existing {terms.repo}{' '}
                <span className="text-ink-3">— one this class already uses</span>
              </Radio>
            </Radio.Group>
          </Form.Item>
        )}

        {kind === 'REPO' && !isEdit && repoSource === 'new' ? (
          <>
            {namesItsOwnRepo && (
              <Form.Item
                name="repo_name"
                label={`${terms.Repo} name`}
                rules={[{ required: true, message: `Name the ${terms.repo}` }]}
                extra={
                  <>
                    Every assignment that opens {terms.anIssue} in this {terms.repo} shares it, so
                    name the container rather than this one assignment.
                    {repoNamePreview}
                  </>
                }
              >
                <Input placeholder="quizzes-2026" />
              </Form.Item>
            )}

            <Form.Item
              name="template"
              label={`Template ${terms.repo}`}
              extra={
                <>
                  Optional. Leave empty to create a blank, private{' '}
                  <code className="text-ink-1">{repoSlug}-template</code>
                  {web.isGitLab ? ' in your group’s templates subgroup' : ''}.
                </>
              }
            >
              <Select
                showSearch={{ filterOption: false, onSearch: setTemplateQuery }}
                placeholder="Leave empty for a blank template, or search…"
                loading={templateLoading}
                notFoundContent={
                  templateLoading ? (
                    <span className="text-sm text-ink-3">
                      <Spin size="small" /> Searching…
                    </span>
                  ) : (
                    <span className="text-sm text-ink-3">
                      {templateQuery.trim().length >= 2
                        ? `No template ${terms.repos} found`
                        : `Type to search ${web.label} for a template`}
                    </span>
                  )
                }
                options={groupTemplateOptions(templateOptions, t => (
                  <span className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-2">
                      <span className="font-medium">{t.full_name}</span>
                      {t.private && <Pill hue="honey">Private</Pill>}
                    </span>
                    <span className="text-xs text-ink-3">
                      {Number(t.stargazers_count) > 0 && `⭐${t.stargazers_count} `}
                      {t.language ?? ''}
                    </span>
                  </span>
                ))}
              />
            </Form.Item>
          </>
        ) : kind === 'SUBMISSION' ? null : (
          <Form.Item
            name="target_id"
            label={{ REPO: 'Repository', FORM: 'Form' }[kind]}
            extra={
              kind === 'REPO' && !isEdit
                ? `Students who already have a copy of this ${terms.repo} keep it; the assignment is added to it.`
                : undefined
            }
            rules={[{ required: true, message: 'Pick a target' }]}
          >
            <Select
              showSearch={{ optionFilterProp: 'label' }}
              disabled={isEdit}
              placeholder={`Select a ${kind.toLowerCase()}…`}
              options={targetOptions}
              notFoundContent={<span className="text-sm text-ink-3">{emptyTargetHint}</span>}
            />
          </Form.Item>
        )}

        <Section n={gradingStep} title="Grading & schedule" className="mt-2" />

        <div className="grid grid-cols-1 md:grid-cols-2 gap-x-4">
          <Form.Item
            name="weight"
            label="Weight"
            rules={[{ required: true, message: 'Enter a weight' }]}
          >
            <WithAddon after="%" block>
              {/* Inline: antd's own width rule outranks a Tailwind utility. */}
              <InputNumber min={0} style={{ width: '100%', minWidth: 0 }} />
            </WithAddon>
          </Form.Item>
          <Form.Item
            name="tokens_per_hour"
            label="Tokens per extension hour"
            extra="Leave empty to use the classroom's price. 0 turns extensions off for this assignment."
          >
            <InputNumber
              min={0}
              precision={0}
              placeholder={`Classroom default (${classroomTokensPerHour})`}
              style={{ width: '100%' }}
            />
          </Form.Item>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-x-4">
          <Form.Item name="release_at" label="Release date">
            <DatePicker showTime className="w-full" format="MMM D, YYYY h:mm A" />
          </Form.Item>
          <Form.Item name="student_deadline" label="Student deadline">
            <DatePicker showTime className="w-full" format="MMM D, YYYY h:mm A" />
          </Form.Item>
          <Form.Item name="grader_deadline" label="Grader deadline">
            <DatePicker showTime className="w-full" format="MMM D, YYYY h:mm A" />
          </Form.Item>
        </div>

        {kind === 'REPO' && (
          <>
            <Section n={gradingStep + 1} title="Where feedback goes" className="mt-2" />
            <FeedbackPlacePicker
              value={feedbackPlace}
              onChange={setFeedbackPlace}
              issueAvailable={mode === 'ISSUE'}
            />
          </>
        )}

        <Section n={gradingStep + (kind === 'REPO' ? 2 : 1)} title="Content" className="mt-2" />

        {kind === 'REPO' && (
          <Form.Item
            name="description"
            label={mode === 'ISSUE' ? `${terms.Issue} body` : 'Instructions'}
            extra={
              mode === 'ISSUE'
                ? `Becomes the body of the ${terms.issue} created in each student ${terms.repo}.`
                : 'Shown to students with the assignment.'
            }
          >
            <Input.TextArea rows={4} />
          </Form.Item>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-x-4">
          <Form.Item name="page_ids" label="Linked pages">
            <Select
              mode="multiple"
              showSearch={{ optionFilterProp: 'label' }}
              placeholder="Pages students should read"
              options={pages.map(p => ({ value: p.id, label: p.title || 'Untitled' }))}
            />
          </Form.Item>
          <Form.Item name="slide_ids" label="Linked slides">
            <Select
              mode="multiple"
              showSearch={{ optionFilterProp: 'label' }}
              placeholder="Slide decks for this assignment"
              options={slides.map(d => ({ value: d.id, label: d.title || 'Untitled' }))}
            />
          </Form.Item>
        </div>

        {(kind === 'REPO' || kind === 'SUBMISSION') && (
          <>
            <Form.Item
              name="instructions_page_id"
              label="Instructions page"
              extra="Shown to students as this assignment's instructions. Defaults to the first page linked above; pick a different one if you'd rather show that."
            >
              <Select
                showSearch={{ optionFilterProp: 'label' }}
                placeholder="Link a page above first"
                options={pages
                  .filter(p => linkedPageIds.includes(p.id))
                  .map(p => ({ value: p.id, label: p.title || 'Untitled' }))}
              />
            </Form.Item>
            {instructionsPageIsDraft && (
              <div className="flex items-center gap-1.5 -mt-3 mb-4 text-sm text-amber-600 dark:text-amber-400">
                <IconAlertTriangle size={14} className="shrink-0" />
                This page is still a draft — students won&apos;t see it until it&apos;s published.
              </div>
            )}
          </>
        )}

        {kind === 'SUBMISSION' && (
          <>
            {showSubmissionNotes ? (
              <Form.Item
                name="description"
                label="Submission notes (optional)"
                extra="For something the instructions page doesn't cover — e.g. file naming or packaging – or full instructions if they don't warrant a full page (just one or two lines)."
              >
                <Input.TextArea
                  rows={3}
                  placeholder="Do not submit any binaries. Do not include your build folder in the zip file."
                />
              </Form.Item>
            ) : (
              <TextLink
                className="-mt-2 mb-4 inline-block"
                onClick={() => setShowSubmissionNotes(true)}
              >
                + Add submission notes
              </TextLink>
            )}
          </>
        )}
      </Form>
    </Drawer>
  );
};

export default AssignmentFormModal;
