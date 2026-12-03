/**
 * Start a secondary collaborator call right away, alongside a required baseline call, without
 * letting its failure escape before (or unless) the caller consumes it.
 *
 * - A synchronous throw from `start` becomes a rejected promise instead of interrupting the
 *   caller, so the baseline that was already started keeps its own error semantics.
 * - The returned promise is marked as handled. The caller awaits it only once the baseline has
 *   succeeded; if the baseline fails first, the secondary outcome is dropped and a rejection must
 *   not surface as an unhandled rejection.
 *
 * Awaiting the returned promise still yields the original value or the original rejection reason.
 */
export function startInParallel<T>(start: () => Promise<T>): Promise<T> {
  let promise: Promise<T>;
  try {
    promise = start();
  } catch (error) {
    promise = Promise.reject(error);
  }
  promise.catch(() => {});
  return promise;
}
