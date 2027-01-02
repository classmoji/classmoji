/** Which focused elements keep the presenter's shortcuts to themselves. */
import { test, expect } from '@playwright/test';
// @ts-expect-error -- jsdom ships no type declarations; only the constructor is used.
import { JSDOM } from 'jsdom';
import { isKeyOfContent } from '../../app/utils/presenterKeys.ts';

const { document } = new JSDOM(
  '<section><button id="slide"></button><input id="input">' +
    '<div contenteditable="true"><p id="typing"></p></div>' +
    '<div class="code-exercise"><button id="run"></button></div></section>'
).window;
const of = (id: string) => isKeyOfContent(document.getElementById(id));

test('a key on a slide is the presenter’s', () => {
  expect(of('slide')).toBe(false);
  expect(isKeyOfContent(document.body)).toBe(false);
  expect(isKeyOfContent(document)).toBe(false);
  expect(isKeyOfContent(null)).toBe(false);
});

test('a key where someone types, or anywhere in a code exercise, is not', () => {
  expect(of('input')).toBe(true);
  expect(of('typing')).toBe(true);
  expect(of('run')).toBe(true);
});
