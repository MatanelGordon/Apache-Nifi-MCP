/** Such as “1 step” and “2 steps”. */
export const count = (amount: number, word: string): string => `${amount} ${amount === 1 ? word : `${word}s`}`;

/** Whole seconds, at least one, for messages. */
export const seconds = (ms: number): string => count(Math.max(1, Math.round(ms / 1000)), 'second');
