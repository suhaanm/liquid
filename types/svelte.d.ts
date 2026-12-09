import type { LiquidApi, LiquidOptions, ExposeDefinition } from './client.js';

export declare function initLiquid(options?: LiquidOptions): LiquidApi;
export declare function liquidExpose<T = unknown>(name: string, definition: ExposeDefinition<T> | (() => T)): () => void;
export declare const Liquid: LiquidApi;
export type { LiquidApi, LiquidOptions, ExposeDefinition } from './client.js';
