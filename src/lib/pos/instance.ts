/**
 * Only one till window per browser profile.
 *
 * The whole till lives in one IndexedDB record. Two open tabs would each hold their own copy on
 * screen and could overwrite each other's sales. We take a Web Lock for the life of the page; a
 * second tab does not get it and is told to close. (Electron already has its own single-instance
 * lock in main.cjs.)
 */
type LockManagerLike = {
  request: (
    name: string,
    options: { ifAvailable: boolean },
    callback: (lock: object | null) => Promise<void> | void,
  ) => Promise<unknown>;
};

let claim: Promise<boolean> | null = null;

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function claimTillInstance(): Promise<boolean> {
  if (claim) return claim;
  const locks = (typeof navigator !== "undefined" ? (navigator as unknown as { locks?: LockManagerLike }).locks : undefined);
  if (!locks?.request) {
    claim = Promise.resolve(true);
    return claim;
  }
  claim = (async () => {
    // A quick reload can still be releasing the old page's lock, so try a few times.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const granted = await new Promise<boolean>((resolve) => {
        locks
          .request("beerflow-pos-till", { ifAvailable: true }, (lock) => {
            if (!lock) {
              resolve(false);
              return undefined;
            }
            resolve(true);
            return new Promise<void>(() => undefined); // hold until the page closes
          })
          .catch(() => resolve(true));
      });
      if (granted) return true;
      await wait(700);
    }
    return false;
  })();
  return claim;
}
