/**
 * Unit tests for `publishViewportSlice` (`app/components/embedViewport.ts`):
 * the embedding host's `classmoji:page-viewport` message becomes three CSS
 * custom properties on the document root, not React state — see the module's
 * own comment for why (a render-per-scroll-tick regression this replaced).
 */
import { test, expect } from '@playwright/test';
// @ts-expect-error -- jsdom ships no type declarations; only the constructor is used.
import { JSDOM } from 'jsdom';

import { publishViewportSlice } from '../../app/components/embedViewport.ts';

test.describe('publishViewportSlice', () => {
  test('is a no-op without a document (this module may load on the server)', () => {
    expect(typeof document).toBe('undefined');
    expect(() => publishViewportSlice({ visibleTop: 0, visibleBottom: 100 })).not.toThrow();
  });

  test.describe('with a document', () => {
    const g = globalThis as Record<string, unknown>;
    const installed: string[] = [];

    test.beforeAll(() => {
      const dom = new JSDOM('<!doctype html><html><body></body></html>');
      for (const key of ['window', 'document']) {
        if (key in g) continue;
        g[key] = key === 'window' ? dom.window : (dom.window as Record<string, unknown>).document;
        installed.push(key);
      }
    });

    test.afterAll(() => {
      for (const key of installed) delete g[key];
    });

    test('sets top, bottom, and their midpoint as the center', () => {
      publishViewportSlice({ visibleTop: 40, visibleBottom: 640 });
      const root = document.documentElement.style;
      expect(root.getPropertyValue('--embed-viewport-top')).toBe('40px');
      expect(root.getPropertyValue('--embed-viewport-bottom')).toBe('640px');
      expect(root.getPropertyValue('--embed-viewport-center')).toBe('340px');
    });

    test('a later call overwrites the earlier values (no transition, no accumulation)', () => {
      publishViewportSlice({ visibleTop: 0, visibleBottom: 100 });
      publishViewportSlice({ visibleTop: 500, visibleBottom: 1000 });
      const root = document.documentElement.style;
      expect(root.getPropertyValue('--embed-viewport-top')).toBe('500px');
      expect(root.getPropertyValue('--embed-viewport-bottom')).toBe('1000px');
      expect(root.getPropertyValue('--embed-viewport-center')).toBe('750px');
    });

    test('a negative top (scrolled past the slice start) is passed through as is', () => {
      publishViewportSlice({ visibleTop: -50, visibleBottom: 50 });
      const root = document.documentElement.style;
      expect(root.getPropertyValue('--embed-viewport-top')).toBe('-50px');
      expect(root.getPropertyValue('--embed-viewport-center')).toBe('0px');
    });
  });
});
