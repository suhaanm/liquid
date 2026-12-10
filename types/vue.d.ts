import type { LiquidApi, LiquidOptions, ExposeDefinition, LiquidChangeInfo, LiquidSession, LiquidRun, LiquidAskOptions, LiquidRunState } from './client.js';

/** A read-only ref (Vue's Ref / ComputedRef: `.value`); Vue's own types are not imported. */
export interface LiquidRef<T> { readonly value: T }

export declare const LiquidPlugin: { install(app: any, options?: LiquidOptions): void };
/** Hand component state and actions to changes (ctx.app) while the component is mounted. */
export declare function useLiquidExpose<T = unknown>(name: string, definition: ExposeDefinition<T> | (() => T)): void;
/** The person's changes (and those for everyone), a ref kept up to date ([] until Liquid has them, and when it is off). */
export declare function useLiquidChanges(): LiquidRef<LiquidChangeInfo[]>;
/** The server's session answer (who the person is, owner, features, brand, paused), or null. */
export declare function useLiquidSession(): LiquidRef<LiquidSession | null>;
export type UseLiquidRun = { [K in keyof LiquidRunState]: LiquidRef<LiquidRunState[K]> } & {
  run: LiquidRef<LiquidRun | null>;
  ask(prompt: string, options?: LiquidAskOptions): LiquidRun;
  keep(): Promise<unknown>;
  undo(): Promise<void>;
  reply(text: string): Promise<unknown>;
  cancel(): Promise<void>;
  reset(): void;
};
/** A request to the agent from your own UI (refs); `useLiquidRun(run)` follows a run you already have. */
export declare function useLiquidRun(run?: LiquidRun | null): UseLiquidRun;
export declare const Liquid: LiquidApi;
export type { LiquidApi, LiquidOptions, ExposeDefinition, LiquidChangeInfo, LiquidSession, LiquidRun, LiquidRunState } from './client.js';
