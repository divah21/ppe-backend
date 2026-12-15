import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The signed-in user behind the current request, for records written far from the route
 * (the stock ledger trigger reads it through the movement context).
 */
const store = new AsyncLocalStorage<{ userId: string }>();

export const runAsActor = (userId: string, fn: () => void) => store.run({ userId }, fn);

export const currentActorId = (): string | null => store.getStore()?.userId ?? null;
