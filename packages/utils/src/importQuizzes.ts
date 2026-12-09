/**
 * Which source quizzes a class-to-class import brings, once it copies quizzes
 * at all (quizzes offered in the new classroom, and a repository picked with
 * its quizzes or the modules selected): every quiz EXCEPT those of a
 * repository the importer picked without its quizzes.
 *
 * The one rule the copiers share: the modules phase for the quizzes placed in
 * a module, `copyQuizzesInNoModule` for those in none, and the import wizard's
 * count. A quiz of a repository not picked (or whose copy failed) still comes,
 * with no repository; one of a repository copied with its quizzes comes on
 * that repository's copy.
 */
export const importBringsQuiz = (
  quizRepositoryId: string | null,
  declinedRepositoryIds: ReadonlySet<string>
): boolean => quizRepositoryId === null || !declinedRepositoryIds.has(quizRepositoryId);

/**
 * Whether an import copies quizzes into its new classroom at all: quiz import
 * is offered (the quiz runtime is configured), and the new class will have
 * quizzes on. The server decides that after the settings copy
 * (`classroomImport.quizzesCopyable`): the "features" group copies the
 * source's switch, and without it the new class keeps the default, on.
 */
export const importCopiesQuizzes = ({
  quizzesOffered,
  featuresSelected,
  sourceQuizzesEnabled,
}: {
  quizzesOffered: boolean;
  /** The "features" settings group, which copies the source's quizzes switch. */
  featuresSelected: boolean;
  /** The source's switch; anything but `false` is on. */
  sourceQuizzesEnabled: boolean | undefined;
}): boolean => quizzesOffered && !(featuresSelected && sourceQuizzesEnabled === false);

/** What the quiz count reads of a source, as the import picker loads it. */
export interface ImportQuizCountSource {
  repositories?: ReadonlyArray<{
    id: string;
    /** All of the repository's quizzes. */
    _count?: { quizzes?: number };
    /** Of its quizzes, those with no assignment (in no module). */
    quizzes_in_no_module?: number;
  }>;
  /** Quizzes with no assignment and no repository. */
  quizzes_in_no_module?: number;
  /** Quizzes placed in a module (with an assignment) and no repository. */
  placed_quizzes_without_repository?: number;
  quizzes_enabled?: boolean;
}

/**
 * The number of quizzes an import copies, as the wizard shows it and the
 * create's dry run reports it: what the server copies.
 *
 * None unless `importCopiesQuizzes`, and something copies quizzes: a
 * repository picked with its quizzes, or the modules. Then every source quiz
 * comes except those of a repository picked without its quizzes
 * (`importBringsQuiz`, the rule both server copiers share):
 *   - a repository picked with its quizzes: all of them (its copy brings them);
 *   - a repository not picked: its quizzes in no module, and with the modules
 *     its placed ones too (each without a repository);
 *   - no repository: the quizzes in no module, and with the modules the
 *     placed ones.
 */
export const quizzesToImport = ({
  source,
  selectedModules,
  quizzesOffered,
  modulesSelected,
  featuresSelected,
}: {
  source: ImportQuizCountSource | null | undefined;
  /** The picked repositories, by id. */
  selectedModules: ReadonlyMap<string, { includeQuizzes?: boolean }>;
  quizzesOffered: boolean;
  modulesSelected: boolean;
  /** The "features" settings group, which copies the source's quizzes switch. */
  featuresSelected: boolean;
}): number => {
  if (
    !source ||
    !importCopiesQuizzes({
      quizzesOffered,
      featuresSelected,
      sourceQuizzesEnabled: source.quizzes_enabled,
    })
  ) {
    return 0;
  }
  const repositories = source.repositories ?? [];
  const anyWithQuizzes = repositories.some(r => selectedModules.get(r.id)?.includeQuizzes === true);
  if (!anyWithQuizzes && !modulesSelected) return 0;
  // Picked without its quizzes: the server's `includeQuizzes !== true`.
  const declined = new Set(
    repositories
      .filter(r => selectedModules.has(r.id) && selectedModules.get(r.id)?.includeQuizzes !== true)
      .map(r => r.id)
  );
  let total = 0;
  for (const repository of repositories) {
    if (!importBringsQuiz(repository.id, declined)) continue;
    const all = repository._count?.quizzes ?? 0;
    if (selectedModules.get(repository.id)?.includeQuizzes === true) {
      total += all;
      continue;
    }
    const inNoModule = repository.quizzes_in_no_module ?? 0;
    total += inNoModule + (modulesSelected ? Math.max(all - inNoModule, 0) : 0);
  }
  total += source.quizzes_in_no_module ?? 0;
  if (modulesSelected) total += source.placed_quizzes_without_repository ?? 0;
  return total;
};

/**
 * The source quizzes an import leaves behind, by what would bring them
 * (`quizzesToImport`'s rule, from the other side): with `quizzesToImport`,
 * they add up to every quiz of the source.
 */
export interface QuizzesLeftBehind {
  /** Every quiz of the source. */
  total: number;
  /** All quizzes of the repositories picked without their quizzes. */
  ofRepositoriesWithout: number;
  /** Placed in a module (and not of those repositories), with the modules not copied. */
  placed: number;
  /** In no module (and not of those repositories), when nothing copies quizzes. */
  inNoModule: number;
  /**
   * When the features settings copy the source's quizzes switch, which is
   * off: the quizzes the rest of the selection would copy with quizzes on
   * (`quizzesToImport` with the switch on), which leaving those settings out
   * brings. The causes above are counted as if the switch were on: while it
   * is off, each of their advice brings its quizzes only with those settings
   * left out as well (`sourceSwitchOff`).
   */
  switchedOff: number;
  /** The features settings copy the source's quizzes switch, which is off. */
  sourceSwitchOff: boolean;
}

/**
 * What `quizzesToImport` leaves out of the source's quizzes, by cause. Null
 * when quiz import is not offered here (nothing in the selection would bring
 * them), and when the selection asks for no coursework: no repository of the
 * source picked and the modules not copied.
 */
export const quizzesLeftBehind = ({
  source,
  selectedModules,
  quizzesOffered,
  modulesSelected,
  featuresSelected,
}: Parameters<typeof quizzesToImport>[0]): QuizzesLeftBehind | null => {
  if (!source || !quizzesOffered) return null;
  const repositories = source.repositories ?? [];
  if (!modulesSelected && !repositories.some(r => selectedModules.has(r.id))) return null;
  const left: QuizzesLeftBehind = {
    total: 0,
    ofRepositoriesWithout: 0,
    placed: 0,
    inNoModule: 0,
    switchedOff: 0,
    sourceSwitchOff: false,
  };
  const anyWithQuizzes = repositories.some(r => selectedModules.get(r.id)?.includeQuizzes === true);
  // Something copies quizzes: a repository picked with them, or the modules.
  const copiesAny = anyWithQuizzes || modulesSelected;
  const leave = (placed: number, inNoModule: number) => {
    if (!modulesSelected) left.placed += placed;
    if (!copiesAny) left.inNoModule += inNoModule;
  };
  for (const repository of repositories) {
    const all = repository._count?.quizzes ?? 0;
    const inNoModule = repository.quizzes_in_no_module ?? 0;
    left.total += all;
    const picked = selectedModules.get(repository.id);
    if (picked?.includeQuizzes === true) continue;
    // Picked without its quizzes: the server's `includeQuizzes !== true`.
    if (picked) left.ofRepositoriesWithout += all;
    else leave(Math.max(all - inNoModule, 0), inNoModule);
  }
  const loose = source.quizzes_in_no_module ?? 0;
  const placedWithoutRepository = source.placed_quizzes_without_repository ?? 0;
  left.total += loose + placedWithoutRepository;
  leave(placedWithoutRepository, loose);
  // The copied switch keeps out what the rest would bring.
  if (
    !importCopiesQuizzes({
      quizzesOffered,
      featuresSelected,
      sourceQuizzesEnabled: source.quizzes_enabled,
    })
  ) {
    left.sourceSwitchOff = true;
    left.switchedOff = quizzesToImport({
      source,
      selectedModules,
      quizzesOffered,
      modulesSelected,
      featuresSelected: false,
    });
  }
  return left;
};
