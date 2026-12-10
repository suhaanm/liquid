import type { LiquidApi, LiquidOptions, ExposeDefinition, LiquidChangeInfo, LiquidSession, LiquidRun, LiquidAskOptions, LiquidRunState } from './client.js';

/** The Svelte store contract (works with `$store` in Svelte 3, 4 and 5); svelte's own types are not imported. */
export interface LiquidReadable<T> { subscribe(run: (value: T) => void): () => void }

export declare function initLiquid(options?: LiquidOptions): LiquidApi;
export declare function liquidExpose<T = unknown>(name: string, definition: ExposeDefinition<T> | (() => T)): () => void;
/** The person's changes (and those for everyone): [] until Liquid has them, and when it is off. */
export declare const liquidChanges: LiquidReadable<LiquidChangeInfo[]>;
/** The server's session answer (who the person is, owner, features, brand, paused), or null. */
export declare const liquidSession: LiquidReadable<LiquidSession | null>;
export declare function useLiquidChanges(): LiquidReadable<LiquidChangeInfo[]>;
export declare function useLiquidSession(): LiquidReadable<LiquidSession | null>;
export interface LiquidRunStore extends LiquidReadable<LiquidRunState & { run: LiquidRun | null }> {
  ask(prompt: string, options?: LiquidAskOptions): LiquidRun;
  keep(): Promise<unknown>;
  undo(): Promise<void>;
  reply(text: string): Promise<unknown>;
  cancel(): Promise<void>;
  reset(): void;
}
/** A request to the agent from your own UI, as a store; `liquidRun(run)` follows a run you already have. */
export declare function liquidRun(run?: LiquidRun | null): LiquidRunStore;
export declare const useLiquidRun: typeof liquidRun;
export declare const Liquid: LiquidApi;
export type { LiquidApi, LiquidOptions, ExposeDefinition, LiquidChangeInfo, LiquidSession, LiquidRun, LiquidRunState } from './client.js';
