// Types for useliquid/client (and the global window.Liquid the script tag defines).

export interface LiquidUser {
  id: string;
  name?: string;
  email?: string;
  tenant?: string;
}

export interface LiquidOptions {
  /** The Liquid server; by default the folder liquid.js came from. */
  server?: string;
  /** Project id (default: the page's host). */
  project?: string;
  /** A signed token for the person (identity.mode "signed"). */
  token?: string;
  /** The person, with open identity. */
  user?: LiquidUser;
  /** A same-origin URL that says who is signed in (asked again after navigation). */
  identity?: string;
  /** A fresh token when the session must be renewed. */
  getToken?: () => string | null | undefined | Promise<string | null | undefined>;
  credentials?: 'omit' | 'same-origin' | 'include';
  /** Headers for changes' calls to your own API (ctx.api). */
  apiHeaders?: Record<string, string> | ((url: string) => Record<string, string> | Promise<Record<string, string>>);
  /** Other origins of your API that changes may call. */
  apiOrigins?: string[];
  /** Add the CSRF token server-rendered frameworks expect to ctx.api writes (default true). */
  csrf?: boolean;
  position?: 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';
  lockPosition?: boolean;
  theme?: 'dark' | 'light' | 'auto';
  accent?: string;
  shortcut?: string;
  orb?: boolean;
  widget?: boolean;
  zIndex?: number;
  labels?: Record<string, string>;
  dir?: 'ltr' | 'rtl';
  /** The language Liquid answers in (default: the page's lang). */
  lang?: string;
  exclude?: string[];
  fonts?: boolean;
  frames?: boolean;
  network?: boolean;
  repairSnapshots?: boolean;
  trustedTypesPolicy?: string;
  nonce?: string;
  /** One event stream per browser shared by its tabs (default true). */
  sharedStream?: boolean;
  /** See, edit or redact every page context before it leaves the browser. */
  beforeSend?: (context: Record<string, unknown>) => Record<string, unknown>;
  /** Start automatically from the script tag (default true). */
  auto?: boolean;
  [key: string]: unknown;
}

export interface LiquidChangeInfo {
  id: string;
  title: string;
  summary?: string;
  scope: 'user' | 'global';
  status: string;
  enabled: boolean;
  [key: string]: unknown;
}

export interface ExposeDefinition<T = unknown, A = unknown, R = unknown> {
  description?: string;
  get?: () => T | Promise<T>;
  call?: (args: A) => R | Promise<R>;
  value?: T;
  args?: Record<string, unknown>;
}

export type LiquidEvent =
  | 'changes' | 'session' | 'route' | 'toast' | 'runs' | 'offline' | 'excluded' | 'notifications'
  | 'open' | 'close' | 'request' | 'kept' | 'undone' | '*';

export interface LiquidApi {
  readonly version: string;
  init(options?: LiquidOptions): LiquidApi;
  /** Who the person is now; identify(null) on sign-out. */
  identify(user: LiquidUser | null, token?: string | null): LiquidApi;
  /** Hand live state and actions to changes (ctx.app). Returns a function that removes it. */
  expose<T = unknown>(name: string, definition: ExposeDefinition<T> | (() => T) | T): () => void;
  open(prompt?: string): void;
  close(): void;
  pause(): unknown;
  resume(): unknown;
  /** Change the widget's look at runtime. */
  configure(options: { theme?: 'dark' | 'light' | 'auto'; accent?: string | null }): LiquidApi;
  on(event: LiquidEvent | string, handler: (...args: any[]) => void): () => void;
  readonly changes: LiquidChangeInfo[];
  /** Remove Liquid from the page entirely. */
  destroy(): Promise<void>;
  readonly core: unknown;
}

export declare const Liquid: LiquidApi;
export default Liquid;
export declare function serverFromScriptSrc(src: string, base?: string): string | null;

declare global {
  interface Window {
    Liquid?: LiquidApi;
    liquidSettings?: LiquidOptions;
    liquidQueue?: unknown[] | { push(item: unknown[]): unknown };
  }
}
