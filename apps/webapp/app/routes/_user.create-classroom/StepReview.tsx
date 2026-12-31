import { Pill } from '@classmoji/ui-components';
import { Card, Avatar } from 'antd';
import {
  CheckCircleOutlined,
  BookOutlined,
  FileTextOutlined,
  QuestionCircleOutlined,
} from '@ant-design/icons';
import type {
  CreateClassroomFormValues,
  GitOrganizationOption,
  ImportSelections,
  ModuleConfig,
  ImportableClassroom,
} from './types';
import { projectTemplateNotes, titleToIdentifier } from '@classmoji/utils';
import { importPlanLines } from '@classmoji/services/import-plan-lines';
import FreePlanCopyNotice from './FreePlanCopyNotice';
import { quizzesToImport } from './utils';

interface StepReviewProps {
  formValues: CreateClassroomFormValues;
  gitOrgs: GitOrganizationOption[];
  slugPreview: string;
  contentRepoName?: string | null;
  importEnabled: boolean;
  sourceClassroom?: ImportableClassroom;
  selectedModules: Map<string, ModuleConfig>;
  importSelections?: ImportSelections;
  /** Quiz import is offered wherever the quiz runtime is configured; otherwise quizzes go unmentioned. */
  quizzesOffered: boolean;
  /** The background service is configured here: the template copies run in it. */
  backgroundAvailable: boolean;
  /** The creator is on Pro (so is the new class). Off: the Free-plan notice shows. */
  onPro: boolean;
  /** The new class's students need no git account: it has no repositories. */
  noRepositories?: boolean;
}

/** Distinct non-empty template refs across a classroom's repositories. */
const distinctTemplateCount = (classroom?: ImportableClassroom): number =>
  new Set((classroom?.repositories ?? []).map(m => (m.template ?? '').trim()).filter(Boolean)).size;

/**
 * Human labels for the enabled "Also copy" groups, with counts where known.
 *
 * `isSourceOwner` gates the API-keys line rather than trusting the selection:
 * the server refuses to copy keys out of a class the requester only teaches, so
 * listing them here would promise something that is about to be stripped.
 */
const copySummaryParts = (
  selections: ImportSelections,
  counts?: ImportableClassroom['_count'],
  templateCount = 0,
  isSourceOwner = false
): string[] => {
  const parts: string[] = [];
  if (selections.grading) parts.push('grading & late penalty');
  const scaleCount = (counts?.emoji_mappings ?? 0) + (counts?.letter_grade_mappings ?? 0);
  if (selections.gradeScales && scaleCount > 0) parts.push(`grade scales (${scaleCount})`);
  if (selections.tokens) parts.push('tokens');
  if (selections.features) parts.push('features & appearance');
  if (selections.aiConfig) parts.push('AI config');
  if (selections.apiKeys && isSourceOwner) parts.push('API keys');
  if (selections.pages && (counts?.pages ?? 0) > 0) parts.push(`pages (${counts?.pages})`);
  if (selections.slides && (counts?.slides ?? 0) > 0) parts.push(`slide decks (${counts?.slides})`);
  if (selections.modules && (counts?.modules ?? 0) > 0) parts.push(`modules (${counts?.modules})`);
  if (selections.forms && (counts?.forms ?? 0) > 0) parts.push(`forms (${counts?.forms})`);
  if (selections.lexicon && (counts?.lexicon_terms ?? 0) > 0)
    parts.push(`lexicon terms (${counts?.lexicon_terms})`);
  if (selections.duplicateTemplates && templateCount > 0)
    parts.push(`private template copies (${templateCount})`);
  if (selections.calendar && (counts?.calendar_events ?? 0) > 0)
    parts.push(`calendar events (${counts?.calendar_events})`);
  return parts;
};

const StepReview = ({
  formValues,
  gitOrgs,
  slugPreview,
  contentRepoName,
  importEnabled,
  sourceClassroom,
  selectedModules,
  importSelections,
  quizzesOffered,
  backgroundAvailable,
  onPro,
  noRepositories = false,
}: StepReviewProps) => {
  const { git_org_id, name } = formValues;
  const selectedOrg = gitOrgs.find(o => o.id === git_org_id);

  // Calculate totals
  let totalAssignments = 0;

  if (importEnabled && sourceClassroom && selectedModules.size > 0) {
    sourceClassroom.repositories?.forEach(m => {
      if (selectedModules.has(m.id)) {
        totalAssignments += m._count?.assignments || 0;
      }
    });
  }
  // Every combination, a repository picked or not: the modules alone bring
  // quizzes too.
  const totalQuizzes = quizzesToImport({
    source: importEnabled ? sourceClassroom : null,
    selectedModules,
    quizzesOffered,
    modulesSelected: !!importSelections?.modules,
    featuresSelected: !!importSelections?.features,
  });

  // A picked team repository's Github Project template is copied as it is,
  // and may not work in another organization: the rule the import's plan and
  // its job's warnings read (`projectTemplateNotes`), under the titles the
  // copies take. At most one note.
  const templateNotes =
    importEnabled && sourceClassroom
      ? projectTemplateNotes({
          sourceOrganizationId: sourceClassroom.git_organization?.id ?? null,
          target: { provider: 'GITHUB', organizationId: git_org_id || null },
          repositories: (sourceClassroom.repositories ?? [])
            .filter(m => selectedModules.has(m.id))
            .map(m => ({
              title: titleToIdentifier(m.title),
              type: m.type,
              hasProjectTemplate: m.has_project_template === true,
            })),
        })
      : [];

  // The plan's other lines for this selection, from the function the dry run
  // reads (`importPlanLines`): the quizzes it leaves behind and what would
  // bring them, and which templates no installation of the import reads.
  const planLines =
    importEnabled && sourceClassroom
      ? importPlanLines({
          source: sourceClassroom,
          selectedModules,
          quizzesOffered,
          backgroundAvailable,
          featuresSelected: !!importSelections?.features,
          modulesSelected: !!importSelections?.modules,
          pagesSelected: !!importSelections?.pages,
          lexiconSelected: !!importSelections?.lexicon,
          // No organization picked yet: nowhere for the copies to go.
          duplicateTemplates: !!importSelections?.duplicateTemplates && !!selectedOrg,
          sourceOrg: sourceClassroom.git_organization
            ? {
                provider: sourceClassroom.git_organization.provider ?? '',
                login: sourceClassroom.git_organization.login,
              }
            : null,
          targetOrg: { provider: 'GITHUB', login: selectedOrg?.login ?? '' },
        })
      : { quizzesLeft: null, lexiconLeft: null, templateNote: null, templateLines: [] };
  // In the plan's order: the project template note, the quizzes, the lexicon
  // left behind (its term marks dropped from the copied pages), each template
  // no installation reads. Not the plan's general template line
  // (`planLines.templateNote`): it gives a person nothing to act on.
  const reviewNotes = [
    ...templateNotes,
    ...(planLines.quizzesLeft ? [planLines.quizzesLeft] : []),
    ...(planLines.lexiconLeft ? [planLines.lexiconLeft] : []),
    ...planLines.templateLines,
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      <Card
        title={
          <div className="flex items-center gap-2">
            <CheckCircleOutlined className="text-green-500" />
            <span>Classroom Details</span>
          </div>
        }
        size="small"
      >
        <div className="space-y-3">
          <div className="flex justify-between">
            <span className="text-ink-3">Organization</span>
            <div className="flex items-center gap-2">
              {selectedOrg?.avatar_url && <Avatar src={selectedOrg.avatar_url} size={20} />}
              <span>{selectedOrg?.login}</span>
            </div>
          </div>
          <div className="flex justify-between">
            <span className="text-ink-3">Name</span>
            <span className="font-medium">{name}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-ink-3">Slug</span>
            <code className="bg-yellow-100 dark:bg-yellow-900/30 text-yellow-800 dark:text-yellow-200 px-2 py-0.5 rounded text-sm">
              {slugPreview}
            </code>
          </div>
          {contentRepoName && (
            <div className="flex justify-between">
              <span className="text-ink-3">Content repo</span>
              <code className="bg-page-over text-ink-1 px-2 py-0.5 rounded text-sm">
                {contentRepoName}
              </code>
            </div>
          )}
          {/* The Details step's checkbox, in its own words. */}
          {noRepositories && (
            <div className="flex justify-between">
              <span className="text-ink-3">Students don&rsquo;t need a Github account</span>
              <span className="font-medium">Yes</span>
            </div>
          )}
        </div>
      </Card>

      {importEnabled && sourceClassroom && !onPro && (
        <FreePlanCopyNotice quizzesOffered={quizzesOffered} />
      )}

      {reviewNotes.length > 0 && (
        <div
          data-testid="review-notes"
          className="max-h-48 min-w-0 space-y-1 overflow-y-auto break-words rounded-lg border border-amber-bord bg-amber-bg px-3 py-2 text-xs text-amber-ink"
        >
          {reviewNotes.map(note => (
            <p key={note}>{note}</p>
          ))}
        </div>
      )}

      {importEnabled && sourceClassroom && importSelections && (
        <Card
          title={
            <div className="flex items-center gap-2">
              <CheckCircleOutlined className="text-blue-500" />
              <span>Settings &amp; Content Copy</span>
            </div>
          }
          size="small"
        >
          {(() => {
            const parts = copySummaryParts(
              importSelections,
              sourceClassroom._count,
              distinctTemplateCount(sourceClassroom),
              sourceClassroom.is_owner
            );
            return parts.length > 0 ? (
              <div className="text-sm text-ink-1">
                Copying from {sourceClassroom.name}: {parts.join(', ')}.
                <div className="mt-1 text-xs text-ink-3">
                  Pages, slide decks, forms and modules arrive as drafts.
                  {importSelections.forms &&
                    (sourceClassroom._count?.forms ?? 0) > 0 &&
                    ' Forms come without their responses.'}
                </div>
              </div>
            ) : (
              <div className="text-ink-3">No settings or content selected.</div>
            );
          })()}
        </Card>
      )}

      {importEnabled && selectedModules.size > 0 ? (
        <Card
          title={
            <div className="flex items-center gap-2">
              <BookOutlined className="text-blue-500" />
              <span>Import Summary</span>
            </div>
          }
          size="small"
        >
          <div className="space-y-3">
            <div className="flex justify-between">
              <span className="text-ink-3">Source</span>
              <div className="flex items-center gap-2">
                {sourceClassroom?.git_organization?.avatar_url && (
                  <Avatar src={sourceClassroom.git_organization.avatar_url} size={16} />
                )}
                <span>{sourceClassroom?.name}</span>
              </div>
            </div>
            <div className="flex justify-between items-center">
              <span className="text-ink-3">Repositories</span>
              <Pill hue="indigo">
                <BookOutlined />
                {selectedModules.size}
              </Pill>
            </div>
            <div className="flex justify-between items-center">
              <span className="text-ink-3">Assignments</span>
              <Pill hue="mint">
                <FileTextOutlined />
                {totalAssignments}
              </Pill>
            </div>
            {quizzesOffered && (
              <div className="flex justify-between items-center">
                <span className="text-ink-3">Quizzes</span>
                <Pill hue="orchid">
                  <QuestionCircleOutlined />
                  {totalQuizzes}
                </Pill>
              </div>
            )}
            <div className="pt-2 border-t border-line text-sm text-ink-3">
              All deadlines will be cleared.{' '}
              {quizzesOffered ? 'Repositories and quizzes' : 'Repositories'} will start unpublished.
            </div>
          </div>
        </Card>
      ) : noRepositories && totalQuizzes === 0 ? null : (
        <Card
          title={
            <div className="flex items-center gap-2">
              <BookOutlined className="text-ink-3" />
              <span>Import</span>
            </div>
          }
          size="small"
        >
          {/* A class with no student repositories has none to mention. */}
          {!noRepositories && (
            <div className="text-ink-3">
              No repositories will be imported. You can add repositories later.
            </div>
          )}
          {/* The modules bring quizzes without any repository (none when quiz
              import is not offered: quizzesToImport counts 0 then). */}
          {totalQuizzes > 0 && (
            <div className={`flex justify-between items-center${noRepositories ? '' : ' mt-3'}`}>
              <span className="text-ink-3">Quizzes</span>
              <Pill hue="orchid">
                <QuestionCircleOutlined />
                {totalQuizzes}
              </Pill>
            </div>
          )}
        </Card>
      )}
    </div>
  );
};

export default StepReview;
