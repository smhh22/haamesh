import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./libraryPersistence', () => ({ persistReadingState: vi.fn(async () => undefined) }));

import type { ReadingState } from '@hamesh/storage';
import { useReadingStore } from '../stores/readingStore';
import { persistReadingState } from './libraryPersistence';
import { bookStatus, FINISHED_FRACTION, markBookStatus, statusForProgress } from './readingStatus';

const put = (state: Partial<ReadingState> & { bookId: string }) =>
  useReadingStore.getState().save({
    locator: { kind: 'cfi', cfi: 'epubcfi(/6/4!/4/2)', fraction: 0.4 },
    fraction: 0.4,
    status: 'reading',
    updatedAt: 1,
    ...state,
  });

beforeEach(() => {
  useReadingStore.setState({ states: {} });
  vi.mocked(persistReadingState).mockClear();
});

describe('statusForProgress', () => {
  it('is reading while the book is in progress', () => {
    expect(statusForProgress(0, 'unread')).toBe('reading');
    expect(statusForProgress(0.5, 'reading')).toBe('reading');
    expect(statusForProgress(FINISHED_FRACTION - 0.001, 'reading')).toBe('reading');
  });

  it('finishes at the end, by fraction or by the reader end signal', () => {
    expect(statusForProgress(FINISHED_FRACTION, 'reading')).toBe('finished');
    expect(statusForProgress(1, 'reading')).toBe('finished');
    // Scrolled mode never reports a fraction near 1; the reader's atEnd does.
    expect(statusForProgress(0.62, 'reading', true)).toBe('finished');
  });

  it('does not reopen a finished book while it is being reread', () => {
    expect(statusForProgress(0.1, 'finished')).toBe('finished');
    expect(statusForProgress(0, 'finished', false)).toBe('finished');
  });

  it('ignores a nonsensical fraction', () => {
    expect(statusForProgress(Number.NaN, 'reading')).toBe('reading');
    expect(statusForProgress(Number.NaN, 'unread', true)).toBe('finished');
  });
});

describe('markBookStatus', () => {
  it('marks a never-opened book finished without a position', () => {
    put({ bookId: 'a', status: 'unread', fraction: 0, locator: null });
    markBookStatus('a', 'finished');
    expect(bookStatus('a')).toBe('finished');
    expect(useReadingStore.getState().states.a).toMatchObject({ status: 'finished', fraction: 0 });
    expect(persistReadingState).toHaveBeenCalledTimes(1);
  });

  it('keeps the position when marking finished and restarts when marking reading', () => {
    put({ bookId: 'b', status: 'reading', fraction: 0.7 });
    markBookStatus('b', 'finished');
    expect(useReadingStore.getState().states.b).toMatchObject({
      status: 'finished',
      fraction: 0.7,
      locator: { kind: 'cfi' },
    });
    markBookStatus('b', 'reading');
    expect(useReadingStore.getState().states.b).toMatchObject({
      status: 'reading',
      fraction: 0,
      locator: null,
    });
  });

  it('defaults to unread for an unknown book', () => {
    expect(bookStatus('missing')).toBe('unread');
  });
});
