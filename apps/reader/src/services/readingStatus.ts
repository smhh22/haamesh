import type { ReadingState, ReadingStatus } from '@hamesh/storage';
import { useReadingStore } from '../stores/readingStore';
import { persistReadingState } from './libraryPersistence';

/**
 * A progress report this close to the end counts as finished. The reader
 * reports the final page explicitly as well; this threshold covers formats
 * and players that only report a fraction.
 */
export const FINISHED_FRACTION = 0.995;

/**
 * The status a progress write carries (audit R3): reaching the end finishes
 * the book. Re-reading a finished book does not reopen it on its own — that
 * is what "Mark as reading" is for — so a finished status is sticky here.
 */
export const statusForProgress = (
  fraction: number,
  current: ReadingStatus,
  atEnd = false,
): ReadingStatus => {
  if (atEnd || (Number.isFinite(fraction) && fraction >= FINISHED_FRACTION)) return 'finished';
  return current === 'finished' ? 'finished' : 'reading';
};

/** A book's status as the library shows it; books never opened are unread. */
export const bookStatus = (bookId: string): ReadingStatus =>
  useReadingStore.getState().states[bookId]?.status ?? 'unread';

/**
 * Set a book's status by hand. Marking it finished keeps the position, so
 * opening it lands where the reader left off; marking it reading starts over
 * from the top, which is what someone rereading a book wants.
 */
export const markBookStatus = (bookId: string, status: 'reading' | 'finished'): void => {
  const existing = useReadingStore.getState().states[bookId];
  const now = Date.now();
  const state: ReadingState =
    status === 'finished'
      ? {
          bookId,
          locator: existing?.locator ?? null,
          fraction: existing?.fraction ?? 0,
          status,
          updatedAt: now,
        }
      : { bookId, locator: null, fraction: 0, status, updatedAt: now };
  useReadingStore.getState().save(state);
  void persistReadingState(state);
};
