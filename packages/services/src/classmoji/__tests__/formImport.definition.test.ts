/**
 * What a form's copy stores as its field list (`importableFormDefinition`):
 * the source's questions as they are, minus the source's people (a
 * `roster_select`'s materialized options), with a peer review's scope mapped
 * onto the target or widened to the whole class. Pure: no database.
 */
import { describe, expect, it } from 'vitest';
import { importableFormDefinition, scopedTagIds } from '../formImport.service.ts';

const PERSON_ID = '0b7e9a52-0000-4000-8000-000000000001';
const ROSTER_OPTIONS = [{ id: PERSON_ID, label: 'Ada Lovelace (ada)' }];

const roster = (over: Record<string, unknown> = {}) => ({
  id: '11111111-0000-4000-8000-000000000001',
  type: 'roster_select',
  label: 'Who would you like to work with?',
  optionSource: 'roster',
  multiple: true,
  options: ROSTER_OPTIONS,
  ...over,
});

const review = (scope: Record<string, unknown>) => ({
  id: '22222222-0000-4000-8000-000000000002',
  type: 'repeat_group',
  label: 'Rate each teammate',
  required: true,
  repeat: { over: 'teammates', scope, exclude_self: true, require_all_targets: true },
  fields: [
    {
      id: '33333333-0000-4000-8000-000000000003',
      type: 'opinion_scale',
      label: 'Contribution',
      scale: { min: 1, max: 5 },
    },
    roster({ id: '44444444-0000-4000-8000-000000000004', multiple: false }),
  ],
});

const maps = {
  repositories: { 'repo-src': 'repo-dst' },
  tags: { 'tag-src': 'tag-dst' },
};

describe('importableFormDefinition', () => {
  it('keeps every question, field ids and options_from included', () => {
    const fields = [
      { id: 'a', type: 'short_text', label: 'Name', required: true },
      {
        id: 'b',
        type: 'ranked_choice',
        label: 'Projects',
        ranks: 1,
        options: [{ id: 'o1', label: 'One' }],
      },
      { id: 'c', type: 'dropdown', label: 'First pick', options_from: 'b', options: [] },
      { id: 'd', type: 'paragraph', text: 'Read the brief first.' },
    ];
    const { definition, widenedScopes } = importableFormDefinition(
      { definition_version: 1, fields },
      maps
    );
    expect(definition).toEqual({ definition_version: 1, fields });
    expect(widenedScopes).toBe(0);
  });

  it('drops the source roster from every roster_select, nested ones included', () => {
    const { definition } = importableFormDefinition(
      { definition_version: 1, fields: [roster(), review({ by: 'tag', tag_id: 'tag-src' })] },
      maps
    );
    const text = JSON.stringify(definition);
    expect(text).not.toContain(PERSON_ID);
    expect(text).not.toContain('Ada Lovelace');
    const [top, group] = (definition as { fields: Array<Record<string, unknown>> }).fields;
    expect(top.options).toEqual([]);
    expect(top).toMatchObject({ optionSource: 'roster', multiple: true });
    expect((group.fields as Array<Record<string, unknown>>)[1].options).toEqual([]);
  });

  it('maps a tag or repository scope onto the target, keeping only that id', () => {
    const tagged = importableFormDefinition(
      [review({ by: 'tag', tag_id: 'tag-src', repository_id: 'repo-src' })],
      maps
    );
    expect((tagged.definition as Array<{ repeat: { scope: unknown } }>)[0].repeat.scope).toEqual({
      by: 'tag',
      tag_id: 'tag-dst',
    });
    const byRepo = importableFormDefinition(
      [review({ by: 'repository', repository_id: 'repo-src' })],
      maps
    );
    expect((byRepo.definition as Array<{ repeat: { scope: unknown } }>)[0].repeat.scope).toEqual({
      by: 'repository',
      repository_id: 'repo-dst',
    });
    expect(tagged.widenedScopes + byRepo.widenedScopes).toBe(0);
  });

  it('widens a scope it cannot map to the whole class, and counts it', () => {
    const { definition, widenedScopes } = importableFormDefinition(
      [
        review({ by: 'repository', repository_id: 'repo-not-copied' }),
        review({ by: 'tag', tag_id: 'tag-of-another-class' }),
      ],
      maps
    );
    const scopes = (definition as Array<{ repeat: { scope: unknown } }>).map(f => f.repeat.scope);
    expect(scopes).toEqual([{ by: 'classroom' }, { by: 'classroom' }]);
    expect(widenedScopes).toBe(2);
    expect(JSON.stringify(definition)).not.toMatch(/repo-not-copied|tag-of-another-class/);
  });

  it('keeps a class-wide scope as it is, without stray ids', () => {
    const { definition, widenedScopes } = importableFormDefinition(
      [review({ by: 'classroom', tag_id: 'tag-src' })],
      maps
    );
    expect((definition as Array<{ repeat: { scope: unknown } }>)[0].repeat.scope).toEqual({
      by: 'classroom',
    });
    expect(widenedScopes).toBe(0);
  });

  it('keeps the stored shape: a bare list stays a list; nothing becomes null', () => {
    expect(importableFormDefinition([roster()], maps).definition).toEqual([
      { ...roster(), options: [] },
    ]);
    expect(importableFormDefinition(null, maps).definition).toBeNull();
    expect(importableFormDefinition('not a definition', maps).definition).toBeNull();
    expect(importableFormDefinition({ no: 'fields' }, maps).definition).toBeNull();
  });

  it('never changes its input', () => {
    const input = {
      definition_version: 1,
      fields: [roster(), review({ by: 'tag', tag_id: 'tag-src' })],
    };
    const before = JSON.stringify(input);
    importableFormDefinition(input, maps);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe('scopedTagIds', () => {
  it('lists the tag ids peer reviews are scoped to, and nothing else', () => {
    expect(
      scopedTagIds({
        definition_version: 1,
        fields: [
          review({ by: 'tag', tag_id: 'tag-1' }),
          review({ by: 'repository', repository_id: 'repo-1', tag_id: 'tag-stray' }),
          roster(),
        ],
      })
    ).toEqual(['tag-1']);
    expect(scopedTagIds([review({ by: 'tag', tag_id: 'tag-2' })])).toEqual(['tag-2']);
    expect(scopedTagIds(null)).toEqual([]);
  });
});
