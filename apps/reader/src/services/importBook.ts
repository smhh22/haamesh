import {
  convertMarkdownToEpub,
  importAudio,
  importBook,
  importVideo,
  isAudioFile,
  isMarkdownFile,
  isVideoFile,
} from '@hamesh/engine';
import type { BookRecord } from '@hamesh/storage';
import { rememberBookFile } from './bookFiles';
import { captureVideoCover } from './videoCover';

export interface ImportedBookFile {
  record: BookRecord;
  file: File;
  cover: Blob | null;
}

/**
 * Import a book into the library. Markdown is converted to EPUB first so the
 * stored bytes, the hash, and the file the reader opens are the same EPUB; the
 * record keeps the original file name for display. The file and cover are
 * returned so the persistence layer can store them; the record only carries a
 * runtime cover URL.
 */
export const importBookFile = async (file: File): Promise<ImportedBookFile> => {
  const bookFile = isMarkdownFile(file) ? await convertMarkdownToEpub(file) : file;
  const imported = isAudioFile(bookFile)
    ? await importAudio(bookFile)
    : isVideoFile(bookFile)
      ? await importVideo(bookFile)
      : await importBook(bookFile);
  const { metadata } = imported;
  let { cover } = imported;
  // Videos carry no artwork; frame a still so a course does not look like a
  // grid of empty plates (best effort — the placeholder stays on failure).
  if (!cover && isVideoFile(bookFile)) {
    cover = (await captureVideoCover(bookFile))?.blob ?? null;
  }
  const now = Date.now();
  const coverPath =
    cover && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(cover) : null;

  rememberBookFile(metadata.hash, bookFile);

  return {
    record: {
      ...metadata,
      id: metadata.hash,
      category: null,
      tags: [],
      groupId: null,
      filePath: file.name,
      coverPath,
      coverMime: cover?.type || null,
      addedAt: now,
      updatedAt: now,
    },
    file: bookFile,
    cover,
  };
};
