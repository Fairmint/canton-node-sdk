/**
 * Call every listener, even when one throws: an error must not skip the others or leave the caller's bookkeeping half
 * done. Each error is rethrown on a fresh task, where the host reports it as uncaught.
 */
export function notifyListeners(listeners: Iterable<() => void>): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (error) {
      setTimeout(() => {
        throw error;
      }, 0);
    }
  }
}
