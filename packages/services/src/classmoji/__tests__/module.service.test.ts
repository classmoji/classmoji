import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const classroomFindUnique = vi.fn();
const moduleFindMany = vi.fn();
const moduleFindFirst = vi.fn();
const moduleFindUnique = vi.fn();
const moduleUpdate = vi.fn();
const moduleDelete = vi.fn();
const itemFindFirst = vi.fn();
const itemFindMany = vi.fn();
const itemCreate = vi.fn();
const itemUpdate = vi.fn();
const itemDeleteMany = vi.fn();
const assignmentFindMany = vi.fn();
const assignmentDeleteMany = vi.fn();
const queryRaw = vi.fn();
const transaction = vi.fn();
const targetFindFirst = vi.fn();

vi.mock('@classmoji/database', () => ({
  default: () => ({
    classroom: { findUnique: classroomFindUnique },
    module: {
      findMany: moduleFindMany,
      findFirst: moduleFindFirst,
      findUnique: moduleFindUnique,
      update: moduleUpdate,
      delete: moduleDelete,
    },
    moduleItem: {
      findFirst: itemFindFirst,
      findMany: itemFindMany,
      create: itemCreate,
      update: itemUpdate,
      deleteMany: itemDeleteMany,
    },
    page: { findFirst: targetFindFirst },
    slide: { findFirst: targetFindFirst },
    $transaction: transaction,
  }),
}));

vi.mock('@classmoji/utils', async () => ({
  titleToIdentifier: (s: string) => s.toLowerCase(),
  // The real rule: the student view's assignment filter is under test below.
  openToStudents: (await import('../../../../utils/src/assignmentVisibility.ts')).openToStudents,
}));

const {
  isItemPublished,
  isItemPubliclyVisible,
  setPublic,
  addItem,
  reorderItems,
  moveItemToModule,
  QUIZ_ITEM_REFUSAL,
  listForClassroom,
  deleteById,
  isHiddenQuizzesRefusal,
  MODULE_HAS_HIDDEN_QUIZZES,
  MODULE_HIDDEN_QUIZZES_MESSAGE,
  reorderModules,
  moveItemToModuleEnd,
  findOtherModulesHolding,
} = await import('../module.service.ts');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('isItemPublished', () => {
  it('hides a draft page and shows a published one', () => {
    expect(isItemPublished({ item_type: 'PAGE', page: { is_draft: true } } as never)).toBe(false);
    expect(isItemPublished({ item_type: 'PAGE', page: { is_draft: false } } as never)).toBe(true);
  });

  it('shows a repository only when it is published', () => {
    expect(
      isItemPublished({ item_type: 'REPOSITORY', repository: { is_published: false } } as never)
    ).toBe(false);
    expect(
      isItemPublished({ item_type: 'REPOSITORY', repository: { is_published: true } } as never)
    ).toBe(true);
  });

  it('hides a DRAFT quiz and shows a non-draft one', () => {
    expect(isItemPublished({ item_type: 'QUIZ', quiz: { status: 'DRAFT' } } as never)).toBe(false);
    expect(isItemPublished({ item_type: 'QUIZ', quiz: { status: 'PUBLISHED' } } as never)).toBe(
      true
    );
  });

  it('hides a DRAFT form but keeps an OPEN or CLOSED one', () => {
    const form = (status: string) =>
      isItemPublished({ item_type: 'FORM', form: { status, access: 'CLASSROOM' } } as never);
    expect(form('DRAFT')).toBe(false);
    expect(form('OPEN')).toBe(true);
    // CLOSED stays visible on purpose: students should still see the thing they
    // were asked to fill in, reading honestly as "Closed". Only DRAFT — never
    // published, no revision to render — is hidden.
    expect(form('CLOSED')).toBe(true);
  });

  it('hides an item whose target is missing', () => {
    expect(isItemPublished({ item_type: 'SLIDE', slide: null } as never)).toBe(false);
    expect(isItemPublished({ item_type: 'FORM', form: null } as never)).toBe(false);
  });
});

describe('isItemPubliclyVisible', () => {
  it('requires is_public on top of published, for pages and slides alike', () => {
    // Published-to-students is not published-to-the-web.
    const page = (is_draft: boolean, is_public: boolean) =>
      isItemPubliclyVisible({ item_type: 'PAGE', page: { is_draft, is_public } } as never);
    expect(page(false, true)).toBe(true);
    expect(page(false, false)).toBe(false);
    expect(page(true, true)).toBe(false);

    const slide = (is_draft: boolean, is_public: boolean) =>
      isItemPubliclyVisible({ item_type: 'SLIDE', slide: { is_draft, is_public } } as never);
    expect(slide(false, true)).toBe(true);
    expect(slide(false, false)).toBe(false);
    expect(slide(true, true)).toBe(false);
  });

  it('never shows a repository or a quiz, however published', () => {
    // Dropped entirely rather than rendered locked — the title alone leaks the
    // assignment before the course wants it public.
    expect(
      isItemPubliclyVisible({
        item_type: 'REPOSITORY',
        repository: { is_published: true },
      } as never)
    ).toBe(false);
    expect(
      isItemPubliclyVisible({ item_type: 'QUIZ', quiz: { status: 'PUBLISHED' } } as never)
    ).toBe(false);
  });

  it('requires access PUBLIC on top of non-draft, for a form', () => {
    // `access` is a form's `is_public`: a PUBLIC form is already a link anyone
    // may open and fill without signing in, so naming it on the public site
    // publishes nothing new. A CLASSROOM form is members-only and is never
    // named there, however published — it becomes a placeholder instead.
    const form = (status: string, access: string) =>
      isItemPubliclyVisible({ item_type: 'FORM', form: { status, access } } as never);

    expect(form('OPEN', 'PUBLIC')).toBe(true);
    expect(form('CLOSED', 'PUBLIC')).toBe(true);
    expect(form('OPEN', 'CLASSROOM')).toBe(false);
    expect(form('CLOSED', 'CLASSROOM')).toBe(false);
    // PUBLIC does not rescue a draft: it is invisible to enrolled students too.
    expect(form('DRAFT', 'PUBLIC')).toBe(false);
    expect(isItemPubliclyVisible({ item_type: 'FORM', form: null } as never)).toBe(false);
  });
});

describe('setPublic', () => {
  // The flag is read and written in one transaction under the module row's
  // lock; hand it a client whose calls are the mocks below.
  const txModuleUpdate = vi.fn();
  const tx = {
    $queryRaw: queryRaw,
    module: { findUnique: moduleFindUnique, update: txModuleUpdate },
  };
  beforeEach(() => {
    transaction.mockImplementation(async (run: (client: typeof tx) => unknown) => run(tx));
    moduleFindFirst.mockResolvedValue({ id: 'mod1' });
    moduleFindUnique.mockResolvedValue({ is_published: false, is_public: false });
    txModuleUpdate.mockResolvedValue({ id: 'mod1' });
  });

  it('flips only is_public, leaving the in-app publish state alone', async () => {
    await setPublic('mod1', true, 'class-1', null);
    expect(txModuleUpdate).toHaveBeenCalledWith({
      where: { id: 'mod1' },
      data: { is_public: true },
    });
    expect(moduleUpdate).not.toHaveBeenCalled();
  });

  it('refuses a module from another classroom', async () => {
    moduleFindFirst.mockResolvedValue(null);
    await expect(setPublic('mod1', true, 'class-2', null)).rejects.toThrow(
      'Module not found in classroom'
    );
    expect(txModuleUpdate).not.toHaveBeenCalled();
  });
});

describe('deleteById', () => {
  // deleteById runs its check and its delete inside one interactive
  // transaction; hand it a client whose calls are the mocks below. The
  // transaction's delete is its OWN mock, apart from the root client's
  // `moduleDelete`: a delete issued outside the transaction would not be under
  // the lock, and has to fail these tests.
  const txModuleDelete = vi.fn();
  const txQuizUpdateMany = vi.fn();
  const txItemCount = vi.fn();
  const tx = {
    $queryRaw: queryRaw,
    assignment: { findMany: assignmentFindMany, deleteMany: assignmentDeleteMany },
    module: { delete: txModuleDelete },
    moduleItem: { count: txItemCount },
    quiz: { updateMany: txQuizUpdateMany },
  };
  beforeEach(() => {
    transaction.mockImplementation(async (run: (client: typeof tx) => unknown) => run(tx));
    queryRaw.mockResolvedValue([{ id: 'mod1' }]);
    moduleFindFirst.mockResolvedValue({ id: 'mod1' });
    txModuleDelete.mockResolvedValue({ id: 'mod1' });
    txItemCount.mockResolvedValue(0);
  });

  it('refuses a module that owns any assignment, of any kind, and deletes nothing', async () => {
    // One read over every assignment type: the refusal does not care whether
    // the page listed them.
    for (const type of ['REPO', 'QUIZ', 'FORM']) {
      assignmentFindMany.mockResolvedValue([{ id: 'a1', type }]);

      await expect(deleteById('mod1', 'class-1', {}, null)).rejects.toThrow(
        'Module still has assignments'
      );
    }
    expect(assignmentFindMany).toHaveBeenCalledWith({
      where: { module_id: 'mod1' },
      select: { type: true },
    });
    expect(assignmentDeleteMany).not.toHaveBeenCalled();
    expect(txQuizUpdateMany).not.toHaveBeenCalled();
    expect(txModuleDelete).not.toHaveBeenCalled();
    expect(moduleDelete).not.toHaveBeenCalled();
  });

  it('where quizzes are hidden, refuses a module held only by quiz assignments, saying why', async () => {
    // To its owner the module looks empty (the page and list_modules list no
    // quiz assignment), so the refusal is coded and says what holds it.
    assignmentFindMany.mockResolvedValue([{ type: 'QUIZ' }, { type: 'QUIZ' }]);

    const refusal = await deleteById('mod1', 'class-1', { quizzesHidden: true }, null).then(
      () => null,
      (error: unknown) => error
    );

    expect(isHiddenQuizzesRefusal(refusal)).toBe(true);
    expect((refusal as Error).message).toBe(MODULE_HIDDEN_QUIZZES_MESSAGE);
    expect((refusal as { code?: string }).code).toBe(MODULE_HAS_HIDDEN_QUIZZES);
    // Nothing deleted, nothing changed: the quiz assignments, their quizzes
    // and the module all stay, and no audit row is written.
    expect(assignmentDeleteMany).not.toHaveBeenCalled();
    expect(txQuizUpdateMany).not.toHaveBeenCalled();
    expect(txModuleDelete).not.toHaveBeenCalled();
    expect(moduleDelete).not.toHaveBeenCalled();
  });

  it('where quizzes show, refuses the same module with the ordinary refusal', async () => {
    assignmentFindMany.mockResolvedValue([{ type: 'QUIZ' }]);

    const refusal = await deleteById('mod1', 'class-1', { quizzesHidden: false }, null).then(
      () => null,
      (error: unknown) => error
    );

    expect((refusal as Error).message).toBe('Module still has assignments');
    expect(isHiddenQuizzesRefusal(refusal)).toBe(false);
    expect(txModuleDelete).not.toHaveBeenCalled();
  });

  it('where quizzes are hidden, refuses a module that also owns other assignments as usual', async () => {
    assignmentFindMany.mockResolvedValue([{ type: 'QUIZ' }, { type: 'REPO' }]);

    const refusal = await deleteById('mod1', 'class-1', { quizzesHidden: true }, null).then(
      () => null,
      (error: unknown) => error
    );
    // The listed assignment is what the owner can act on first.
    expect((refusal as Error).message).toBe('Module still has assignments');
    expect(isHiddenQuizzesRefusal(refusal)).toBe(false);
    expect(assignmentDeleteMany).not.toHaveBeenCalled();
    expect(txModuleDelete).not.toHaveBeenCalled();
  });

  it('deletes a module with no assignments, leaving its items to the cascade', async () => {
    assignmentFindMany.mockResolvedValue([]);

    await deleteById('mod1', 'class-1', {}, null);

    expect(moduleFindFirst).toHaveBeenCalledWith({
      where: { id: 'mod1', classroom_id: 'class-1' },
      select: { id: true },
    });
    // Inside the transaction, never on the root client.
    expect(txModuleDelete).toHaveBeenCalledWith({ where: { id: 'mod1' } });
    expect(moduleDelete).not.toHaveBeenCalled();
    // Its ModuleItem rows go with it through the foreign key (ON DELETE
    // CASCADE); the pages, quizzes, slides and forms they point at stay.
    expect(itemDeleteMany).not.toHaveBeenCalled();
  });

  it('locks the module row before it counts, and counts before it deletes', async () => {
    // The order is the whole point: an assignment moved in at the same moment
    // must be either counted or kept out, never cascade-deleted.
    assignmentFindMany.mockResolvedValue([]);

    await deleteById('mod1', 'class-1', {}, null);

    expect(transaction).toHaveBeenCalledTimes(1);
    const [lock] = queryRaw.mock.calls[0] as [TemplateStringsArray, string];
    expect(lock.join('?')).toMatch(/FROM modules WHERE id = \? FOR UPDATE/);
    expect(queryRaw.mock.calls[0][1]).toBe('mod1');
    const at = (mock: { mock: { invocationCallOrder: number[] } }) =>
      mock.mock.invocationCallOrder[0];
    expect(at(queryRaw)).toBeLessThan(at(assignmentFindMany));
    expect(at(assignmentFindMany)).toBeLessThan(at(txModuleDelete));
  });

  it('reports a module another delete removed while this one waited for the row', async () => {
    // The scoped check passed, then the lock came back with no row: the same
    // refusal as a module that was never there, not a failed DELETE.
    queryRaw.mockResolvedValue([]);

    await expect(deleteById('mod1', 'class-1', {}, null)).rejects.toThrow(
      'Module not found in classroom'
    );
    expect(assignmentFindMany).not.toHaveBeenCalled();
    expect(txModuleDelete).not.toHaveBeenCalled();
  });

  it('refuses a module from another classroom before looking at it', async () => {
    moduleFindFirst.mockResolvedValue(null);

    await expect(deleteById('mod1', 'class-2', {}, null)).rejects.toThrow(
      'Module not found in classroom'
    );
    expect(transaction).not.toHaveBeenCalled();
    expect(txModuleDelete).not.toHaveBeenCalled();
  });
});

describe('reorderModules', () => {
  const txModuleUpdate = vi.fn();
  const tx = { $queryRaw: queryRaw, module: { update: txModuleUpdate, findMany: moduleFindMany } };
  beforeEach(() => {
    transaction.mockImplementation(async (run: (client: typeof tx) => unknown) => run(tx));
    moduleFindMany.mockResolvedValue([{ id: 'b' }, { id: 'c' }, { id: 'a' }]);
  });

  it('locks every module in id order before writing any position', async () => {
    // A move locks the two modules it touches in id order; locking in the
    // caller's order here could deadlock against it.
    await reorderModules('class-1', ['c', 'a', 'b'], null);

    expect(queryRaw.mock.calls.map(call => call[1])).toEqual(['a', 'b', 'c']);
    expect(Math.max(...queryRaw.mock.invocationCallOrder)).toBeLessThan(
      Math.min(...txModuleUpdate.mock.invocationCallOrder)
    );
  });

  it('writes each position as its index, scoped to the classroom', async () => {
    await reorderModules('class-1', ['c', 'a', 'b'], null);

    expect(txModuleUpdate.mock.calls.map(call => call[0])).toEqual([
      { where: { id: 'c', classroom_id: 'class-1' }, data: { position: 0 } },
      { where: { id: 'a', classroom_id: 'class-1' }, data: { position: 1 } },
      { where: { id: 'b', classroom_id: 'class-1' }, data: { position: 2 } },
    ]);
  });

  it('refuses an ordering that is not exactly the classroom modules, writing nothing', async () => {
    await expect(reorderModules('class-1', ['a', 'b'], null)).rejects.toThrow(
      'Ordered module ids must match the classroom modules'
    );
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe('moveItemToModuleEnd', () => {
  const txItemFindFirst = vi.fn();
  const txItemUpdate = vi.fn();
  const txItemFindMany = vi.fn();
  const tx = {
    $queryRaw: queryRaw,
    moduleItem: { findFirst: txItemFindFirst, update: txItemUpdate, findMany: txItemFindMany },
  };
  const move = () => moveItemToModuleEnd('item-1', 'mod-b', 'class-1', null);

  beforeEach(() => {
    transaction.mockImplementation(async (run: (client: typeof tx) => unknown) => run(tx));
    moduleFindFirst.mockResolvedValue({ id: 'mod-b' });
    // The item read, then the target's last item.
    txItemFindFirst
      .mockResolvedValueOnce({ module_id: 'mod-a', item_type: 'PAGE' })
      .mockResolvedValueOnce({ position: 2 });
    txItemUpdate.mockResolvedValue({ id: 'item-1', item_type: 'PAGE', position: 3 });
    txItemFindMany.mockResolvedValue([{ id: 'left-1' }, { id: 'left-2' }]);
  });

  it('puts the item last in the target and closes the gap it left', async () => {
    const result = await move();

    expect(txItemUpdate).toHaveBeenNthCalledWith(1, {
      where: { id: 'item-1' },
      data: { module_id: 'mod-b', position: 3 },
      select: { id: true, item_type: true, position: true },
    });
    expect(txItemFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ module_id: 'mod-a' }) })
    );
    expect(txItemUpdate).toHaveBeenNthCalledWith(2, {
      where: { id: 'left-1' },
      data: { position: 0 },
    });
    expect(txItemUpdate).toHaveBeenNthCalledWith(3, {
      where: { id: 'left-2' },
      data: { position: 1 },
    });
    expect(result.item).toEqual({
      id: 'item-1',
      item_type: 'PAGE',
      position: 3,
      from_module_id: 'mod-a',
    });
  });

  it('locks both modules in id order before writing', async () => {
    await move();

    expect(queryRaw.mock.calls.map(call => call[1])).toEqual(['mod-a', 'mod-b']);
    expect(Math.max(...queryRaw.mock.invocationCallOrder)).toBeLessThan(
      Math.min(...txItemUpdate.mock.invocationCallOrder)
    );
  });

  it('starts an empty target at position 0', async () => {
    txItemFindFirst.mockReset();
    txItemFindFirst
      .mockResolvedValueOnce({ module_id: 'mod-a', item_type: 'PAGE' })
      .mockResolvedValueOnce(null);

    await move();

    expect(txItemUpdate.mock.calls[0][0].data).toEqual({ module_id: 'mod-b', position: 0 });
  });

  it('refuses a target module of another classroom before opening a transaction', async () => {
    moduleFindFirst.mockResolvedValue(null);

    await expect(move()).rejects.toThrow('Module not found in classroom');
    expect(transaction).not.toHaveBeenCalled();
  });

  it('refuses an item of another classroom, writing nothing', async () => {
    txItemFindFirst.mockReset();
    txItemFindFirst.mockResolvedValue(null);

    await expect(move()).rejects.toThrow('Module item not found in classroom');
    expect(txItemUpdate).not.toHaveBeenCalled();
  });

  it('refuses an item that is already in the target', async () => {
    txItemFindFirst.mockReset();
    txItemFindFirst.mockResolvedValue({ module_id: 'mod-b', item_type: 'PAGE' });

    await expect(move()).rejects.toThrow('That item is already in this module');
    expect(txItemUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ['REPOSITORY', 'Repository items cannot be moved'],
    ['QUIZ', QUIZ_ITEM_REFUSAL],
  ])('refuses a legacy %s item', async (item_type, message) => {
    txItemFindFirst.mockReset();
    txItemFindFirst.mockResolvedValue({ module_id: 'mod-a', item_type });

    await expect(move()).rejects.toThrow(message);
    expect(txItemUpdate).not.toHaveBeenCalled();
  });

  it('says so when the target already lists the same page, slide or form', async () => {
    txItemUpdate.mockReset();
    txItemUpdate.mockRejectedValue(
      Object.assign(new Error('unique'), {
        code: 'P2002',
        meta: { target: ['module_id', 'page_id'] },
      })
    );

    await expect(move()).rejects.toThrow('That module already has this item');
  });
});

describe('findOtherModulesHolding', () => {
  it('asks for the other modules of the classroom whose items point at the target', async () => {
    moduleFindMany.mockResolvedValue([{ id: 'mod-9', title: 'Week 1' }]);

    const result = await findOtherModulesHolding('SLIDE', 'slide-1', 'mod-1', 'class-1');

    expect(moduleFindMany).toHaveBeenCalledWith({
      where: {
        classroom_id: 'class-1',
        id: { not: 'mod-1' },
        items: { some: { item_type: 'SLIDE', slide_id: 'slide-1' } },
      },
      orderBy: { position: 'asc' },
      select: { id: true, title: true },
    });
    expect(result).toEqual([{ id: 'mod-9', title: 'Week 1' }]);
  });
});

describe('addItem', () => {
  // The module and the target are both checked against the classroom first.
  beforeEach(() => {
    moduleFindFirst.mockResolvedValue({ id: 'mod1' });
    targetFindFirst.mockResolvedValue({ id: 'target' });
  });

  it('appends at position 0 when the module is empty', async () => {
    itemFindFirst.mockResolvedValue(null);
    itemCreate.mockResolvedValue({ id: 'mi1' });

    await addItem('mod1', 'SLIDE', 'slide1', 'class-1', null);

    expect(itemCreate).toHaveBeenCalledWith({
      data: { module_id: 'mod1', item_type: 'SLIDE', position: 0, slide_id: 'slide1' },
    });
  });

  it('refuses QUIZ: a quiz is placed in a module by its assignment', async () => {
    await expect(addItem('mod1', 'QUIZ', 'quiz1', 'class-1', null)).rejects.toThrow(
      'from the quiz form'
    );
    expect(itemCreate).not.toHaveBeenCalled();
  });

  it('refuses REPOSITORY: repositories are attached to assignments, not modules', async () => {
    await expect(addItem('mod1', 'REPOSITORY' as never, 'repo1', 'class-1', null)).rejects.toThrow(
      'Repositories are attached to assignments'
    );
    expect(itemCreate).not.toHaveBeenCalled();
  });

  it('appends after the last item and maps type to the right column', async () => {
    itemFindFirst.mockResolvedValue({ position: 4 });
    itemCreate.mockResolvedValue({ id: 'mi2' });

    await addItem('mod1', 'PAGE', 'page9', 'class-1', null);

    expect(itemCreate).toHaveBeenCalledWith({
      data: { module_id: 'mod1', item_type: 'PAGE', position: 5, page_id: 'page9' },
    });
  });
});

describe('reorderItems', () => {
  const txItemFindMany = vi.fn();
  const txItemUpdate = vi.fn();
  const tx = {
    $queryRaw: queryRaw,
    moduleItem: { findMany: txItemFindMany, update: txItemUpdate },
  };
  beforeEach(() => {
    transaction.mockImplementation(async (run: (client: typeof tx) => unknown) => run(tx));
  });

  it('sets each item position to its index, scoped to the module', async () => {
    txItemFindMany.mockResolvedValue([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
    await reorderItems('mod1', ['b', 'a', 'c'], 'class-1', null);

    expect(txItemFindMany).toHaveBeenCalledWith({
      // Legacy REPOSITORY and QUIZ items are not in the content list and keep
      // their positions; only content items take part in the exact-set check.
      where: { module_id: 'mod1', item_type: { notIn: ['REPOSITORY', 'QUIZ'] } },
      orderBy: { position: 'asc' },
      select: { id: true },
    });
    expect(txItemUpdate.mock.calls.map(call => call[0])).toEqual([
      { where: { id: 'b', module_id: 'mod1' }, data: { position: 0 } },
      { where: { id: 'a', module_id: 'mod1' }, data: { position: 1 } },
      { where: { id: 'c', module_id: 'mod1' }, data: { position: 2 } },
    ]);
    expect(transaction).toHaveBeenCalledOnce();
  });

  // #567: a move into the module locks its row; without the same lock a
  // reorder read the item set, the move landed, and the reorder's writes left
  // two items on one position.
  it('locks the module row before reading the items it checks', async () => {
    txItemFindMany.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
    await reorderItems('mod1', ['b', 'a'], 'class-1', null);

    expect(queryRaw).toHaveBeenCalledOnce();
    expect(queryRaw.mock.calls[0][1]).toBe('mod1');
    expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      txItemFindMany.mock.invocationCallOrder[0]
    );
  });

  it('rejects incomplete item order payloads, writing nothing', async () => {
    txItemFindMany.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);

    await expect(reorderItems('mod1', ['b'], 'class-1', null)).rejects.toThrow(
      'Ordered item ids must match module items'
    );
    expect(txItemUpdate).not.toHaveBeenCalled();
  });

  it('rejects duplicate item ids in order payloads, writing nothing', async () => {
    txItemFindMany.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);

    await expect(reorderItems('mod1', ['a', 'a'], 'class-1', null)).rejects.toThrow(
      'Ordered item ids must match module items'
    );
    expect(txItemUpdate).not.toHaveBeenCalled();
  });
});

describe('listForClassroom', () => {
  beforeEach(() => {
    classroomFindUnique.mockResolvedValue({ id: 'c1' });
  });

  it('filters out unpublished items for students', async () => {
    moduleFindMany.mockResolvedValue([
      {
        id: 'm1',
        items: [
          { item_type: 'PAGE', page: { classroom_id: 'c1', is_draft: false } },
          { item_type: 'PAGE', page: { classroom_id: 'c1', is_draft: true } },
          { item_type: 'REPOSITORY', repository: { classroom_id: 'c1', is_published: true } },
        ],
      },
    ]);

    const result = await listForClassroom('cls');

    expect(moduleFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { classroom_id: 'c1', is_published: true } })
    );
    expect(result[0].items).toHaveLength(2);
  });

  it('returns everything unfiltered for the teaching team', async () => {
    const modules = [
      { id: 'm1', items: [{ item_type: 'PAGE', page: { classroom_id: 'c1', is_draft: true } }] },
    ];
    moduleFindMany.mockResolvedValue(modules);

    const result = await listForClassroom('cls', { includeUnpublished: true });

    expect(moduleFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { classroom_id: 'c1' } })
    );
    expect(result[0].items).toHaveLength(1);
  });

  it('returns [] when the classroom does not exist', async () => {
    classroomFindUnique.mockResolvedValue(null);
    expect(await listForClassroom('missing')).toEqual([]);
  });

  it('leaves legacy QUIZ items out for every viewer: a quiz is listed by its assignment', async () => {
    const items = [
      { item_type: 'PAGE', page: { classroom_id: 'c1', is_draft: false } },
      { item_type: 'QUIZ', quiz: { classroom_id: 'c1', status: 'PUBLISHED' } },
    ];
    moduleFindMany.mockResolvedValue([{ id: 'm1', items, assignments: [] }]);

    for (const options of [
      { quizzesVisible: true },
      { includeUnpublished: true, quizzesVisible: true },
    ]) {
      const [module] = await listForClassroom('cls', options);
      expect(module.items.map(i => i.item_type)).toEqual(['PAGE']);
    }
  });

  describe('assignments under the student-visibility rule', () => {
    const FUTURE = new Date(Date.now() + 7 * 86_400_000);
    const assignment = (id: string, type: string, over: Record<string, unknown> = {}) => ({
      id,
      type,
      is_published: true,
      release_at: null,
      repository: type === 'REPO' ? { is_published: true } : null,
      quiz: type === 'QUIZ' ? { id: `quiz-${id}`, name: id } : null,
      form: type === 'FORM' ? { status: 'OPEN' } : null,
      ...over,
    });
    const MODULE = {
      id: 'm1',
      items: [],
      assignments: [
        assignment('repo', 'REPO'),
        assignment('repo-unpublished-repo', 'REPO', { repository: { is_published: false } }),
        assignment('unpublished', 'FORM', { is_published: false }),
        assignment('quiz', 'QUIZ'),
        // Past its close date: visible, it only takes no new attempt.
        assignment('quiz-closed', 'QUIZ', { closes_at: new Date(Date.now() - 1000) }),
        assignment('quiz-draft', 'QUIZ', { is_published: false }),
        assignment('quiz-later', 'QUIZ', { release_at: FUTURE }),
        assignment('form', 'FORM'),
        assignment('form-draft', 'FORM', { form: { status: 'DRAFT' } }),
        assignment('form-later', 'FORM', { release_at: FUTURE }),
      ],
    };

    it('shows students only what the rule admits', async () => {
      moduleFindMany.mockResolvedValue([MODULE]);

      const [module] = await listForClassroom('cls', { quizzesVisible: true });

      expect(module.assignments.map(a => a.id)).toEqual(['repo', 'quiz', 'quiz-closed', 'form']);
    });

    it('shows students no quiz assignment where quizzes are hidden', async () => {
      moduleFindMany.mockResolvedValue([MODULE]);

      const [module] = await listForClassroom('cls', { quizzesVisible: false });

      expect(module.assignments.map(a => a.id)).toEqual(['repo', 'form']);
    });

    it('treats quizzes as hidden unless the caller says otherwise', async () => {
      moduleFindMany.mockResolvedValue([MODULE]);

      const [module] = await listForClassroom('cls');

      expect(module.assignments.some(a => a.type === 'QUIZ')).toBe(false);
    });

    it('leaves the teaching team every assignment', async () => {
      moduleFindMany.mockResolvedValue([MODULE]);

      const [module] = await listForClassroom('cls', {
        includeUnpublished: true,
        quizzesVisible: false,
      });

      expect(module.assignments).toHaveLength(MODULE.assignments.length);
    });
  });
});

describe('moveItemToModule', () => {
  const CONTENT_ONLY = { notIn: ['REPOSITORY', 'QUIZ'] };

  beforeEach(() => {
    // Both modules are in the classroom.
    moduleFindFirst.mockResolvedValue({ id: 'scoped' });
    itemUpdate.mockResolvedValue({});
    // The reorder and the compaction are interactive transactions that run
    // against the client they are given (the reorder locks the module row).
    transaction.mockImplementation(async (work: unknown) =>
      typeof work === 'function'
        ? work({ $queryRaw: queryRaw, moduleItem: { findMany: itemFindMany, update: itemUpdate } })
        : Promise.all(work as unknown[])
    );
  });

  afterEach(() => {
    itemFindFirst.mockReset();
    itemFindMany.mockReset();
    itemUpdate.mockReset();
    moduleFindFirst.mockReset();
    transaction.mockReset();
  });

  it('refuses a QUIZ item: a quiz moves with its assignment', async () => {
    itemFindFirst.mockResolvedValue({ id: 'mi-quiz', module_id: 'from', item_type: 'QUIZ' });

    await expect(moveItemToModule('mi-quiz', 'to', ['mi-quiz'], 'cls', null)).rejects.toThrow(
      QUIZ_ITEM_REFUSAL
    );
    expect(itemUpdate).not.toHaveBeenCalled();
    expect(itemFindMany).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('refuses a REPOSITORY item', async () => {
    itemFindFirst.mockResolvedValue({ id: 'mi-repo', module_id: 'from', item_type: 'REPOSITORY' });

    await expect(moveItemToModule('mi-repo', 'to', ['mi-repo'], 'cls', null)).rejects.toThrow(
      'Repository items cannot be moved'
    );
    expect(itemUpdate).not.toHaveBeenCalled();
  });

  it('moves a PAGE item, orders the target and compacts the source, content items only', async () => {
    itemFindFirst.mockResolvedValue({ id: 'mi-page', module_id: 'from', item_type: 'PAGE' });
    itemFindMany.mockImplementation(async ({ where }: { where: { module_id: string } }) =>
      where.module_id === 'to' ? [{ id: 'there' }, { id: 'mi-page' }] : [{ id: 'a' }, { id: 'b' }]
    );

    await moveItemToModule('mi-page', 'to', ['mi-page', 'there'], 'cls', null);

    expect(itemUpdate).toHaveBeenNthCalledWith(1, {
      where: { id: 'mi-page' },
      data: { module_id: 'to' },
    });
    // The target's ordering check and the source's compaction both read the
    // content items only: legacy REPOSITORY and QUIZ rows keep their positions.
    expect(itemFindMany).toHaveBeenCalledWith({
      where: { module_id: 'to', item_type: CONTENT_ONLY },
      orderBy: { position: 'asc' },
      select: { id: true },
    });
    expect(itemFindMany).toHaveBeenCalledWith({
      where: { module_id: 'from', item_type: CONTENT_ONLY },
      orderBy: { position: 'asc' },
      select: { id: true },
    });
    expect(itemUpdate).toHaveBeenCalledWith({
      where: { id: 'mi-page', module_id: 'to' },
      data: { position: 0 },
    });
    expect(itemUpdate).toHaveBeenCalledWith({
      where: { id: 'there', module_id: 'to' },
      data: { position: 1 },
    });
    expect(itemUpdate).toHaveBeenCalledWith({ where: { id: 'a' }, data: { position: 0 } });
    expect(itemUpdate).toHaveBeenCalledWith({ where: { id: 'b' }, data: { position: 1 } });
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it('a reorder within the same module compacts nothing', async () => {
    itemFindFirst.mockResolvedValue({ id: 'mi-page', module_id: 'same', item_type: 'PAGE' });
    itemFindMany.mockResolvedValue([{ id: 'mi-page' }, { id: 'other' }]);

    await moveItemToModule('mi-page', 'same', ['other', 'mi-page'], 'cls', null);

    expect(itemFindMany).toHaveBeenCalledOnce();
    expect(itemFindMany).toHaveBeenCalledWith({
      where: { module_id: 'same', item_type: CONTENT_ONLY },
      orderBy: { position: 'asc' },
      select: { id: true },
    });
    expect(transaction).toHaveBeenCalledOnce();
  });
});
