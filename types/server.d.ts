// Types for useliquid (the server). The configuration is documented in docs/configuration.md.

export type LiquidConfig = Record<string, any>;
export interface LiquidServer {
  readonly adminToken: string;
  listen(port?: number, host?: string): Promise<string>;
  close(options?: { delayMs?: number; timeoutMs?: number; runDrainMs?: number }): Promise<void>;
  handler: (req: any, res: any) => Promise<void>;
  [key: string]: any;
}
export declare const VERSION: string;
export declare const DEFAULTS: LiquidConfig;
export declare function createLiquidServer(config: LiquidConfig, options?: { log?: Pick<Console, 'log' | 'warn' | 'error'> & { event?: (...a: any[]) => void } }): Promise<LiquidServer>;
export declare function startLiquid(config?: LiquidConfig, options?: { cwd?: string }): Promise<LiquidServer & { url: string }>;
export declare function loadConfigFile(cwd?: string, explicit?: string | null): Promise<{ file: string | null; config: LiquidConfig }>;
export declare function resolveConfig(config: LiquidConfig, options?: { cwd?: string; env?: Record<string, string | undefined> }): LiquidConfig;
export declare function createProxy(options: Record<string, any>): any;
export declare function injectScript(html: string, tag: string): string;
export declare function adjustCsp(csp: string, server: string): string;
export declare function signJwt(payload: Record<string, unknown>, secret: string, options?: { expiresIn?: number }): string;
export declare function verifyJwt(token: string, secret: string): Record<string, any>;
export declare function signRequest(secret: string, details: Record<string, any>): Record<string, string>;
export declare function verifyRequestSignature(secret: string | string[], headers: any, body?: string, options?: { maxAgeMs?: number; method?: string | null; path?: string | null }): Record<string, any> | null;
export declare function validateChange(input: Record<string, any>, options?: { allowServer?: boolean; pageOrigin?: string | null; allowHosts?: string[] }): { change: Record<string, any>; errors: string[]; warnings: string[] };
export declare function lintClientCode(js: string, options?: { pageOrigin?: string | null; allowHosts?: string[] }): { errors: string[]; warnings: string[] };
export declare function runFunction(options: Record<string, any>): Promise<{ ok: boolean; result?: unknown; error?: string; logs: Array<{ level: string; text: string; at: number }>; ms: number }>;
