// React's own types are not imported, so these work whether or not @types/react is installed.
type ReactNode = any;
import type { LiquidApi, LiquidOptions, LiquidUser, ExposeDefinition, LiquidChangeInfo, LiquidSession, LiquidRun, LiquidAskOptions, LiquidRunState } from './client.js';

export interface LiquidProviderProps extends Omit<LiquidOptions, 'user' | 'token'> {
  server?: string;
  project?: string;
  user?: LiquidUser | null;
  token?: string | null;
  children?: ReactNode;
}
/** Starts Liquid in the browser (safe in server rendering) and keeps the person in step. */
export declare function LiquidProvider(props: LiquidProviderProps): ReactNode;
/** Hand component state and actions to changes (ctx.app) while the component is mounted. */
export declare function useLiquidExpose<T = unknown>(name: string, definition: ExposeDefinition<T> | (() => T)): void;
export declare function useLiquid(): LiquidApi;
/** The person's changes (and those for everyone), re-rendering as they change: [] until Liquid has them, and when it is off. */
export declare function useLiquidChanges(): LiquidChangeInfo[];
/** The server's session answer (who the person is, owner, features, brand, paused), or null. */
export declare function useLiquidSession(): LiquidSession | null;
export interface UseLiquidRun extends LiquidRunState {
  run: LiquidRun | null;
  /** Start a request (Liquid.ask) and follow it. */
  ask(prompt: string, options?: LiquidAskOptions): LiquidRun;
  keep(): Promise<unknown>;
  undo(): Promise<void>;
  reply(text: string): Promise<unknown>;
  cancel(): Promise<void>;
  /** Forget the request asked here (back to idle). */
  reset(): void;
}
/** A request to the agent from your own UI, re-rendering as it goes; `useLiquidRun(run)` follows a run you already have. */
export declare function useLiquidRun(run?: LiquidRun | null): UseLiquidRun;
export declare const Liquid: LiquidApi;
export type { LiquidApi, LiquidOptions, LiquidUser, ExposeDefinition, LiquidChangeInfo, LiquidSession, LiquidRun, LiquidRunState } from './client.js';
