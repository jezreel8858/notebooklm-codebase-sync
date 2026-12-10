export type Exclusive = <T>(key: string, action: () => Promise<T>) => Promise<T>;
export type Limited = <T>(action: () => Promise<T>) => Promise<T>;

export function createKeyedMutex(): Exclusive {
    const chains = new Map<string, Promise<void>>();
    return async function runExclusive<T>(key: string, action: () => Promise<T>): Promise<T> {
        const previous = chains.get(key) ?? Promise.resolve();
        let release = (): void => {};
        const next = new Promise<void>((resolve) => {
            release = resolve;
        });
        const tail = previous.then(() => next);
        chains.set(key, tail);
        await previous;
        try {
            return await action();
        } finally {
            release();
            if (chains.get(key) === tail) chains.delete(key);
        }
    };
}

export function createSemaphore(maxConcurrency: number): Limited {
    const limit = Math.max(1, Number(maxConcurrency) || 1);
    let active = 0;
    const queue: Array<() => void> = [];
    const release = (): void => {
        const next = queue.shift();
        if (next) next();
        else active--;
    };
    return async function runLimited<T>(action: () => Promise<T>): Promise<T> {
        if (active >= limit) await new Promise<void>((resolve) => queue.push(resolve));
        else active++;
        try {
            return await action();
        } finally {
            release();
        }
    };
}
