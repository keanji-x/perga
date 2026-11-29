// Each subscription owns its one in-flight read and one pending invalidation.
export function createRevalidation(read: (isCurrent: () => boolean) => Promise<void>) {
  let active = true;
  let running = false;
  let pending = false;

  async function run() {
    running = true;
    try {
      do {
        pending = false;
        await read(() => active);
      } while (active && pending);
    } finally {
      running = false;
    }
  }

  return {
    refresh: () => {
      if (!active) return;
      if (running) pending = true;
      else void run();
    },
    dispose: () => {
      active = false;
    },
  };
}
