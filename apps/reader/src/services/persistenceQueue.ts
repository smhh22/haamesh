/**
 * One in-process persistence queue (ADR-0030 D11): sync applies and local
 * stamped mutations run one at a time, so a round snapshot is never trusted
 * over a foreground edit and remote pulls cannot interleave with writes.
 */
let tail: Promise<void> = Promise.resolve();

export const enqueuePersistence = <T>(task: () => Promise<T>): Promise<T> => {
  const run = tail.then(task, task);
  tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
};
