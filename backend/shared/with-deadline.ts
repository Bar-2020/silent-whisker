/**
 * The work's result, or `undefined` once `ms` have passed. Work that is late is left to finish on its
 * own and its failure is ignored, so a check that outlives the request never crashes the function.
 */
export async function withinTime<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let expire: () => void = () => undefined;
  const late = new Promise<undefined>((resolve) => {
    expire = () => {
      resolve(undefined);
    };
  });
  const timer = setTimeout(expire, ms);
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
    work.catch(() => undefined);
  }
}
