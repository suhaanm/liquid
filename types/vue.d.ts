import type { LiquidApi, LiquidOptions, ExposeDefinition } from './client.js';

export declare const LiquidPlugin: { install(app: any, options?: LiquidOptions): void };
/** Hand component state and actions to changes (ctx.app) while the component is mounted. */
export declare function useLiquidExpose<T = unknown>(name: string, definition: ExposeDefinition<T> | (() => T)): void;
export declare const Liquid: LiquidApi;
export type { LiquidApi, LiquidOptions, ExposeDefinition } from './client.js';
