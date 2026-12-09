// React's own types are not imported, so these work whether or not @types/react is installed.
type ReactNode = any;
import type { LiquidApi, LiquidOptions, LiquidUser, ExposeDefinition } from './client.js';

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
export declare const Liquid: LiquidApi;
export type { LiquidApi, LiquidOptions, LiquidUser, ExposeDefinition } from './client.js';
