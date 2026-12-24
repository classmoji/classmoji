import { useState } from 'react';
import { Select, Switch, Avatar, Empty, Tag, Checkbox } from 'antd';
import { TextLink } from '~/components';
import {
  EditOutlined,
  BookOutlined,
  FileTextOutlined,
  QuestionCircleOutlined,
} from '@ant-design/icons';
import { Button } from '@classmoji/ui-components';
import FreePlanCopyNotice from './FreePlanCopyNotice';
import ModuleSelectionDrawer from './ModuleSelectionDrawer';
import { quizzesToImport } from './utils';
import type { ClassroomModule, ImportSelections, ImportableClassroom } from './types';

interface ModuleConfig {
  includeQuizzes: boolean;
}

interface StepImportModulesProps {
  importableClassrooms: ImportableClassroom[];
  importEnabled: boolean;
  setImportEnabled: (enabled: boolean) => void;
  sourceClassroomId: string | null;
  setSourceClassroomId: (id: string | null) => void;
  selectedModules: Map<string, ModuleConfig>;
  setSelectedModules: (repositories: Map<string, ModuleConfig>) => void;
  importSelections: ImportSelections;
  setImportSelections: (selections: ImportSelections) => void;
  /** Gitlab wording (projects, the group's templates subgroup). */
  isGitLab?: boolean;
  /**
   * Quiz import is offered wherever the quiz runtime is configured, on any
   * plan; without it quizzes go unmentioned.
   */
  quizzesOffered: boolean;
  /** The creator is on Pro (so is the new class). Off: the Free-plan notice shows. */
  onPro: boolean;
  /** The new class's students need no git account: it has no repositories to copy. */
  noRepositories?: boolean;
}

/** One "Also copy" toggle row: key, label, sublabel, and an item count that
 * disables the row at zero (null count = settings groups, always available). */
interface CopyGroupRow {
  key: keyof ImportSelections;
  label: string;
  sublabel?: string;
  count?: number | null;
}

const StepImportModules = ({
  importableClassrooms,
  importEnabled,
  setImportEnabled,
  sourceClassroomId,
  setSourceClassroomId,
  selectedModules,
  setSelectedModules,
  importSelections,
  setImportSelections,
  isGitLab = false,
  quizzesOffered,
  onPro,
  noRepositories = false,
}: StepImportModulesProps) => {
  const [drawerOpen, setDrawerOpen] = useState(false);

  const sourceClassroom = importableClassrooms.find(c => c.id === sourceClassroomId);
  const repositories = sourceClassroom?.repositories || [];

  const handleModuleToggle = (moduleId: string, checked: boolean) => {
    const newSelected = new Map(selectedModules);
    if (checked) {
      newSelected.set(moduleId, { includeQuizzes: false });
    } else {
      newSelected.delete(moduleId);
    }
    setSelectedModules(newSelected);
  };

  const handleQuizToggle = (moduleId: string, checked: boolean) => {
    const newSelected = new Map(selectedModules);
    const current = newSelected.get(moduleId) || {};
    newSelected.set(moduleId, { ...current, includeQuizzes: checked });
    setSelectedModules(newSelected);
  };

  const handleSourceChange = (classroomId: string) => {
    const next = importableClassrooms.find(c => c.id === classroomId);
    setSourceClassroomId(classroomId);
    setSelectedModules(new Map());
    // Switching to a class the user only TEACHES unmounts the API-keys row, so a
    // selection made against a previously-picked owned class would be stranded:
    // still set, still summarised on the review step, and impossible to untick
    // because the checkbox is gone. Clear it with the source that justified it.
    if (!next?.is_owner && importSelections.apiKeys) {
      setImportSelections({ ...importSelections, apiKeys: false });
    }
  };

  const handleSelectAll = () => {
    const newSelected = new Map();
    repositories.forEach(m => {
      newSelected.set(m.id, { includeQuizzes: false });
    });
    setSelectedModules(newSelected);
  };

  const handleDeselectAll = () => {
    setSelectedModules(new Map());
  };

  // Distinct non-empty template refs across the WHOLE source classroom — the
  // duplication ceiling, independent of which repositories are selected.
  const distinctTemplates = new Set(
    repositories.map(m => (m.template ?? '').trim()).filter(Boolean)
  ).size;

  // Calculate totals for summary
  let totalAssignments = 0;
  if (sourceClassroom && selectedModules.size > 0) {
    sourceClassroom.repositories?.forEach((m: ClassroomModule) => {
      if (selectedModules.has(m.id)) {
        totalAssignments += m._count?.assignments || 0;
      }
    });
  }
  // Every combination, a repository picked or not: the modules alone bring
  // quizzes too.
  const totalQuizzes = quizzesToImport({
    source: sourceClassroom,
    selectedModules,
    quizzesOffered,
    modulesSelected: importSelections.modules,
    featuresSelected: importSelections.features,
  });

  const quizTag =
    totalQuizzes > 0 ? (
      <Tag
        icon={<QuestionCircleOutlined />}
        color="purple"
        style={{ minWidth: 100, textAlign: 'center' }}
      >
        {totalQuizzes} quiz{totalQuizzes !== 1 ? 'zes' : ''}
      </Tag>
    ) : null;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between p-4 bg-page-over rounded-lg">
        <div>
          <div className="font-medium">Import from existing classroom</div>
          <div className="text-sm text-ink-3">
            {noRepositories
              ? 'Copy pages, slides, modules and settings from another classroom you own or teach'
              : 'Copy repositories and assignments from another classroom you own or teach'}
          </div>
        </div>
        <Switch checked={importEnabled} onChange={setImportEnabled} />
      </div>

      {importEnabled && (
        <>
          {importableClassrooms.length === 0 ? (
            <Empty
              description="You don't have any other classrooms to import from"
              className="py-8"
            />
          ) : (
            <>
              <div>
                <p className="block text-sm font-medium mb-2">Select source classroom</p>
                <Select
                  placeholder="Choose a classroom to import from"
                  value={sourceClassroomId}
                  onChange={handleSourceChange}
                  className="w-full"
                  // Search the class name: an option's children are markup, not text.
                  showSearch={{ optionFilterProp: 'label' }}
                >
                  {importableClassrooms.map(classroom => (
                    <Select.Option key={classroom.id} value={classroom.id} label={classroom.name}>
                      <div className="flex items-center gap-2">
                        {(classroom.git_organization as { avatar_url?: string } | null)
                          ?.avatar_url && (
                          <Avatar
                            src={(classroom.git_organization as { avatar_url: string }).avatar_url}
                            size={16}
                          />
                        )}
                        <span>{classroom.name}</span>
                        {!noRepositories && (
                          <span className="text-ink-3 ml-auto">
                            {classroom.repositories?.length || 0} repositories
                          </span>
                        )}
                      </div>
                    </Select.Option>
                  ))}
                </Select>
              </div>

              {sourceClassroomId && !onPro && (
                <FreePlanCopyNotice quizzesOffered={quizzesOffered} />
              )}

              {sourceClassroomId && noRepositories && (
                <div className="text-sm text-ink-3">
                  Repositories and their assignments are not copied: students of this class
                  don&rsquo;t need a {isGitLab ? 'Gitlab' : 'Github'} account, so it has no student
                  repositories.
                </div>
              )}

              {sourceClassroomId && !noRepositories && (
                <div className="p-4 border border-line rounded-lg">
                  <div className="flex items-center justify-between mb-3">
                    <span className="font-medium">Repositories to Import</span>
                    <Button
                      variant="ghost"
                      className="btn-sm !px-0"
                      onClick={() => setDrawerOpen(true)}
                    >
                      <EditOutlined />
                      Select Repositories
                    </Button>
                  </div>

                  {selectedModules.size > 0 ? (
                    <div className="flex flex-wrap gap-2">
                      <Tag
                        icon={<BookOutlined />}
                        color="blue"
                        style={{ minWidth: 100, textAlign: 'center' }}
                      >
                        {selectedModules.size} repository{selectedModules.size !== 1 ? 's' : ''}
                      </Tag>
                      <Tag
                        icon={<FileTextOutlined />}
                        color="green"
                        style={{ minWidth: 100, textAlign: 'center' }}
                      >
                        {totalAssignments} assignment{totalAssignments !== 1 ? 's' : ''}
                      </Tag>
                      {quizTag}
                    </div>
                  ) : (
                    <>
                      <div className="text-ink-3 text-sm">
                        No repositories selected.{' '}
                        <TextLink onClick={() => setDrawerOpen(true)}>Select repositories</TextLink>
                      </div>
                      {/* The modules bring quizzes without any repository. */}
                      {quizTag && <div className="mt-2 flex flex-wrap gap-2">{quizTag}</div>}
                    </>
                  )}

                  {selectedModules.size > 0 && (
                    <div className="mt-3 text-xs text-ink-3">
                      Deadlines will be removed.{' '}
                      {quizzesOffered ? 'Repositories and quizzes' : 'Repositories'} will start
                      unpublished.
                    </div>
                  )}
                </div>
              )}

              {sourceClassroomId && (
                <div className="p-4 border border-line rounded-lg">
                  <div className="font-medium mb-1">Also copy</div>
                  <div className="text-sm text-ink-3 mb-3">
                    Settings and content to bring over from{' '}
                    {sourceClassroom?.name ?? 'the source classroom'}. Pages, slide decks, forms and
                    modules arrive as drafts.
                  </div>
                  <div className="grid sm:grid-cols-2 gap-x-6 gap-y-2">
                    {(
                      [
                        {
                          key: 'grading',
                          label: 'Grading & late penalty',
                          sublabel: 'late penalty rate, estimated grade for students',
                        },
                        {
                          key: 'gradeScales',
                          label: 'Grade scales',
                          count:
                            (sourceClassroom?._count?.emoji_mappings ?? 0) +
                            (sourceClassroom?._count?.letter_grade_mappings ?? 0),
                          sublabel: 'emoji + letter-grade mappings',
                        },
                        {
                          key: 'tokens',
                          label: 'Tokens & extensions',
                          sublabel: 'default token rate',
                        },
                        {
                          key: 'features',
                          label: 'Features & appearance',
                          sublabel: 'feature toggles, navigation, theme',
                        },
                        {
                          key: 'aiConfig',
                          label: quizzesOffered ? 'AI & quiz config' : 'AI config',
                          sublabel: 'models, reasoning effort, Ask Moji',
                        },
                        // Owners only. A teacher may copy a class they teach but
                        // not lift its LLM credentials out of it; the server
                        // strips this regardless of what the form posts.
                        ...(sourceClassroom?.is_owner
                          ? [
                              {
                                key: 'apiKeys' as const,
                                label: 'AI API keys',
                                sublabel: 'secrets — copy only if you mean to',
                              },
                            ]
                          : []),
                        {
                          key: 'pages',
                          label: 'Pages',
                          count: sourceClassroom?._count?.pages ?? 0,
                          sublabel: 'imported as drafts',
                        },
                        {
                          key: 'slides',
                          label: 'Slide decks',
                          count: sourceClassroom?._count?.slides ?? 0,
                          sublabel: 'imported as drafts',
                        },
                        {
                          key: 'modules',
                          label: 'Modules',
                          count: sourceClassroom?._count?.modules ?? 0,
                          // A module brings the quizzes placed in it, wherever
                          // quiz import is offered.
                          sublabel: quizzesOffered
                            ? 'with their quizzes; other items link only to content you import'
                            : 'items link only to content you import',
                        },
                        {
                          key: 'forms',
                          label: 'Forms',
                          count: sourceClassroom?._count?.forms ?? 0,
                          sublabel: 'questions and assignments, without responses',
                        },
                        {
                          key: 'lexicon',
                          label: 'Lexicon',
                          count: sourceClassroom?._count?.lexicon_terms ?? 0,
                          sublabel: 'terms and definitions; copied pages keep their term marks',
                        },
                        // Templates are for student repositories.
                        ...(noRepositories
                          ? []
                          : [
                              {
                                key: 'duplicateTemplates' as const,
                                label: 'Duplicate template repos',
                                count: distinctTemplates,
                                sublabel: isGitLab
                                  ? "private copies in the group's templates subgroup, so terms stay independent"
                                  : 'private copies in this org — keeps terms independent',
                              },
                            ]),
                        {
                          key: 'calendar',
                          label: 'Calendar events',
                          count: sourceClassroom?._count?.calendar_events ?? 0,
                          sublabel: 'dates copied as-is — edit after import',
                        },
                      ] as CopyGroupRow[]
                    ).map(row => {
                      const disabled = row.count !== undefined && (row.count ?? 0) === 0;
                      return (
                        <Checkbox
                          key={row.key}
                          checked={!disabled && importSelections[row.key]}
                          disabled={disabled}
                          onChange={e =>
                            setImportSelections({
                              ...importSelections,
                              [row.key]: e.target.checked,
                            })
                          }
                        >
                          <span className="text-sm">
                            {row.label}
                            {row.count !== undefined && (
                              <span className="text-ink-3"> ({row.count})</span>
                            )}
                          </span>
                          {row.sublabel && <div className="text-xs text-ink-3">{row.sublabel}</div>}
                        </Checkbox>
                      );
                    })}
                  </div>
                </div>
              )}

              <ModuleSelectionDrawer
                open={drawerOpen}
                onClose={() => setDrawerOpen(false)}
                repositories={repositories}
                selectedModules={selectedModules}
                onModuleToggle={handleModuleToggle}
                onQuizToggle={handleQuizToggle}
                quizzesOffered={quizzesOffered}
                onSelectAll={handleSelectAll}
                onDeselectAll={handleDeselectAll}
              />
            </>
          )}
        </>
      )}
    </div>
  );
};

export default StepImportModules;
