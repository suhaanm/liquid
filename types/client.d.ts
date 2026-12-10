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
  /** No UI at all (`data-widget="false"`): changes still apply, and Liquid.ask() drives requests from your own UI. */
  widget?: boolean;
  /** Render the panel inside this element (a CSS selector or the element) instead of floating over the page (`data-container`). */
  container?: string | Element;
  zIndex?: number;
  /** The widget's words by their English text; a plural message takes its forms, e.g. { one: '{n} Prüfung', other: '{n} Prüfungen' }. */
  labels?: Record<string, string | Partial<Record<'zero' | 'one' | 'two' | 'few' | 'many' | 'other', string>>>;
  dir?: 'ltr' | 'rtl';
  /** The language Liquid answers in (default: the page's lang). */
  lang?: string;
  exclude?: string[];
  /** When the server says this copy of Liquid is too old (LIQUID_MIN_CLIENT_VERSION), reload the page by itself, but only while it is hidden, idle and nothing is typed (default true). */
  reloadWhenOutdated?: boolean;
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
  /** Start automatically from the script tag (default true); `false` (`data-auto="false"`): nothing starts, stores or asks anything until `Liquid.init()` (after consent, say). */
  auto?: boolean;
  /** Liquid stays off on this page entirely: no widget, session, stream, storage or observers; `Liquid.*` calls are harmless no-ops (`data-disabled`; also `liquid=disabled` in the address). */
  disabled?: boolean;
  /** Crawlers and prerender services get no Liquid unless `'run'` (`data-bots`). */
  bots?: 'run' | 'off';
  /** `'strict'` (`data-csp="strict"`): the page's Content-Security-Policy forbids eval; Liquid skips its probes. */
  csp?: 'strict';
  /** Let session-replay and analytics tools record the widget (by default it is masked for them; `data-recordable`). */
  recordable?: boolean;
  /** Put the running core on `Liquid.core` for tests and the console (`data-debug`; `liquid=debug` in the address works only for people who are not owners). Read once, at the page's first start. Never in production: it hands page scripts Liquid's internals. */
  debug?: boolean;
  /** `'trusted'` (`data-owner-api="trusted"`): owner powers asked for by page code (`Liquid.makeGlobal`, `approve`, `reject`, keeping or restoring a change for everyone, deleting one) go ahead without the owner confirming them in the widget. Only for apps with no user-written content and a strict CSP. Read once, at the page's first start. */
  ownerApi?: 'trusted';
  [key: string]: unknown;
}

/** One item for `window.liquidQueue`: `[method, ...args]`, or a function given Liquid once it has started. */
export type LiquidQueueItem = [method: string, ...args: unknown[]] | ((liquid: LiquidApi) => void);

/** A version of a change (`Liquid.versions`), newest first. */
export interface LiquidVersion {
  version: number;
  reason?: string | null;
  verified: boolean;
  summary?: string | null;
  createdAt: number;
  [key: string]: unknown;
}

/** One of the person's notifications (`Liquid.notifications`), newest first. */
export interface LiquidNotification {
  id: string;
  title: string;
  body?: string | null;
  source?: string | null;
  changeId?: string | null;
  read: boolean;
  createdAt: number;
  [key: string]: unknown;
}

/** The answer to `Liquid.makeGlobal`: the change for everyone, or `pending` when it waits for other owners' approval. */
export interface LiquidMakeGlobalResult {
  ok: boolean;
  change?: LiquidChangeInfo;
  pending?: boolean;
  approvalsNeeded?: number;
  approvalId?: string | null;
  existing?: boolean;
  [key: string]: unknown;
}

/** A change waiting for approval (`Liquid.approvals()`, owners), with the code that would go live. */
export interface LiquidApproval {
  changeId: string;
  title: string;
  scope: 'user' | 'global';
  approvalId?: string | null;
  version: number;
  kind?: string;
  requestedBy?: string;
  requestedAt?: number;
  approvals?: string[];
  code: { css?: string; js?: string; routes?: string[]; server?: Array<{ name: string; description?: string; code?: string; schedule?: string }> } | null;
  [key: string]: unknown;
}

/** A request followed by a framework hook / composable / store (useLiquidRun, liquidRun). */
export interface LiquidRunState {
  /** `'idle'` before a request, then the run's status (`'running'`, `'waiting'` for an answer, `'ready'`, `'kept'`, …). */
  status: string;
  proposal: LiquidProposal | null;
  /** The agent's open question (`{ question, options }`), until it is answered. */
  question: { question: string; options?: string[] } | null;
  outcome: LiquidRunOutcome | null;
  /** True while the agent works on it. */
  working: boolean;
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

/** What the server's session answer says (`Liquid.session`), without the session token (which page code never gets); new fields are optional. */
export interface LiquidSession {
  expiresIn: number;
  user: { id: string; name: string; email?: string | null };
  owner: boolean;
  /** The admin role the person's sign-in gives (admin rules), or null. */
  admin?: string | null;
  tenant?: string | null;
  /** `ask: false`: policy.ask refuses this person here (they can still list and switch their changes). `approvals`: for owners, how many other owners must approve a change for everyone. */
  features?: { ask?: boolean; approvals?: number; serverFunctions?: boolean; promote?: boolean; repair?: boolean; dashboard?: boolean; [key: string]: unknown };
  /** The project's branding (an icon is only ever used as an image). */
  brand?: { name?: string; icon?: string } | null;
  /** The snapshot budget (characters) for this project's model. */
  snapshotChars?: number;
  /** An admin's emergency pause: "everyone" (changes for everyone are off) or "all" (every change is off). */
  paused?: null | 'everyone' | 'all';
  /** True when this tab reused the session its previous page made (its `paused` may be out of date: see `core.state.adminPause`). */
  reused?: boolean;
  [key: string]: unknown;
}

export type LiquidRunEvent =
  | 'started' | 'status' | 'step' | 'proposal' | 'verified' | 'question' | 'reply-ack' | 'done' | 'answer' | 'cannot'
  | 'error' | 'cancelled'
  /** the test result could not be sent (after retries): a note, not the run's outcome */
  | 'verify-failed';

/** How a request ended (run.done). */
export type LiquidRunOutcome =
  | { status: 'proposal'; change: LiquidProposal; summary?: string; report?: LiquidTestReport; verified?: boolean; note?: string }
  | { status: 'answered'; text: string }
  | { status: 'cannot'; reason: string; request?: string }
  | { status: 'done'; summary?: string }
  | { status: 'error'; message: string; code?: string; messageKey?: string; messageVars?: Record<string, unknown> }
  | { status: 'cancelled' }
  | { status: 'kept'; change: LiquidProposal; pending?: boolean; approvalsNeeded?: number }
  | { status: 'undone' };

export interface LiquidProposal {
  id: string;
  title: string;
  summary?: string;
  scope?: 'user' | 'global';
  version: { version: number; routes?: string[]; css?: string; js?: string; [key: string]: unknown };
  [key: string]: unknown;
}

/** The result of testing a proposal in this page. */
export interface LiquidTestReport {
  ok: boolean;
  route?: string;
  anchors?: Array<{ selector: string; found: boolean; text?: string; description?: string }>;
  checks?: Array<{ type: string; status: 'pass' | 'fail' | 'skipped'; [key: string]: unknown }>;
  errors?: Array<{ message: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

/** A request to the agent (Liquid.ask), with or without the widget. */
export interface LiquidRun {
  /** The run's id once the server took the request (null before). */
  readonly id: string | null;
  /** The id this page sent with the request (a retried request with it never starts a second run). */
  readonly requestId?: string;
  /** 'starting' | 'running' | 'queued' | 'waiting' | 'ready' | 'answered' | 'cannot' | 'error' | 'cancelled' | 'kept' | 'discarded' */
  readonly status: string;
  /** The change being proposed, once there is one. */
  readonly proposal: LiquidProposal | null;
  /** Events of this request (past ones are replayed to a new handler); `'*'` for all. Returns a function that unsubscribes. */
  on(event: LiquidRunEvent | '*' | string, handler: (data: any, type: string) => void): () => void;
  /** Keep the proposed change (it stays, for this person). For a change for everyone that needs approval the answer has `pending: true`. Keeping a new version of a change for everyone (an owner refining it) asks the owner to confirm it in the widget first; without a widget it fails with code `needs-confirmation` (`declined` when the owner cancels). */
  keep(): Promise<{ ok: boolean; pending?: boolean; approvalsNeeded?: number; [key: string]: unknown } | null>;
  /** Undo the proposal (the page goes back to how it was). */
  undo(): Promise<void>;
  /** Answer the agent's question. */
  reply(text: string): Promise<unknown>;
  /** Stop the request (and undo any proposal). */
  cancel(): Promise<void>;
  /** Settles when the agent finishes (or the request is kept, undone, cancelled, could not start, or Liquid.identify() / destroy() ended it: cancelled). Never rejects. */
  readonly done: Promise<LiquidRunOutcome>;
}

export interface LiquidAskOptions {
  /** Refine this existing change instead of making a new one. */
  changeId?: string;
  /** The element the person means (marked for the agent, like the widget's picker). */
  element?: Element;
  /** Extra items sent with the page context (context.attachments). Reserved: the agent doesn't read them yet. */
  attachments?: unknown[];
}

export type LiquidEvent =
  | 'changes' | 'session' | 'route' | 'toast' | 'runs' | 'resume' | 'offline' | 'excluded' | 'notifications'
  | 'health' | 'log' | 'change-error' | 'admin-pause'
  | 'open' | 'close' | 'request' | 'kept' | 'undone' | 'outdated' | '*';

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
  /** Change the look, language or placement at runtime (e.g. from the app's own theme or language switch); the widget re-renders. Other keys warn. */
  configure(options: { theme?: 'dark' | 'light' | 'auto'; accent?: string | null; labels?: LiquidOptions['labels']; lang?: string | null; dir?: 'ltr' | 'rtl' | null; orb?: boolean; position?: LiquidOptions['position']; shortcut?: string; container?: string | Element | null }): LiquidApi;
  /** Ask the agent for a change from your own UI (works without the widget). */
  ask(prompt: string, options?: LiquidAskOptions): LiquidRun;
  /** Switch one of the person's changes on or off for them (a change for everyone is shown or hidden just for them). */
  setEnabled(changeId: string, enabled: boolean): Promise<void>;
  /** Delete one of the person's changes (an owner deleting a change for everyone confirms it in the widget first). */
  remove(changeId: string): Promise<void>;
  /** Go back to an earlier version of a change. For a change for everyone that needs approval the answer has `pending: true` (an owner confirms it in the widget first). */
  restore(changeId: string, version: number): Promise<{ ok?: boolean; pending?: boolean; approvalsNeeded?: number; [key: string]: unknown }>;
  on(event: LiquidEvent | string, handler: (...args: any[]) => void): () => void;
  readonly changes: LiquidChangeInfo[];
  /** Go back to an earlier version of a change (the same as `restore`). */
  useVersion(changeId: string, version: number): Promise<{ ok?: boolean; pending?: boolean; approvalsNeeded?: number; [key: string]: unknown }>;
  /** Rename one of the person's changes. */
  rename(changeId: string, title: string): Promise<void>;
  /** The versions of a change, newest first. */
  versions(changeId: string): Promise<LiquidVersion[]>;
  /** Suggest one of the person's changes for everyone (the app's owners are told). */
  suggest(changeId: string, note?: string): Promise<void>;
  /** A request for the app's developers (something the agent could not do), with the run it came from. */
  sendRequest(text: string, options?: { runId?: string | null }): Promise<void>;
  /** The person's notifications, newest first (`Liquid.on('notifications')` follows them). */
  notifications(): Promise<LiquidNotification[]>;
  /** Mark one notification read, or several. */
  markRead(ids: string | string[]): Promise<void>;
  /** Owners: apply a kept change of theirs for everyone (one tenant, or a rollout audience); through approvals where the project has them. Asked for by page code, the owner confirms it in the widget first; without a widget it fails with code `needs-confirmation` (unless `ownerApi: 'trusted'`), `declined` when the owner cancels. */
  makeGlobal(changeId: string, options?: { tenant?: string; audience?: unknown }): Promise<LiquidMakeGlobalResult>;
  /** Owners: what waits for approval, with its code. */
  approvals(): Promise<LiquidApproval[]>;
  /** Owners: approve a request (`approvalId` from `approvals()`, or its `version`); confirmed in the widget like `makeGlobal`. */
  approve(changeId: string, options?: { approvalId?: string; version?: number }): Promise<{ ok: boolean; applied?: boolean; approvals?: string[]; approvalsNeeded?: number; already?: boolean; [key: string]: unknown }>;
  /** Owners: reject a request; confirmed in the widget like `makeGlobal`. */
  reject(changeId: string, options?: { approvalId?: string; version?: number; reason?: string }): Promise<{ ok: boolean; already?: boolean; [key: string]: unknown }>;
  /** The server's session answer (who the person is, owner, features, brand), without the session token; a frozen copy; null before it arrives. */
  readonly session: LiquidSession | null;
  /** An admin's emergency pause: null, `'everyone'` or `'all'`. */
  readonly adminPause: LiquidSession['paused'];
  /** Remove Liquid from the page entirely (widget, changes, streams, and its hooks on fetch, XHR, history and attachShadow); `{ forget: true }` also clears what it keeps in this browser (storage, its device cookie). */
  destroy(options?: { forget?: boolean }): Promise<void>;
  /** True when Liquid is turned off on this page (data-disabled, liquidSettings.disabled, liquid=disabled in the address, or a crawler). */
  readonly disabled: boolean;
  /** A view of the running core, for tests and debugging only: `undefined` unless debugging is on (`liquidSettings.debug`, `data-debug`, or `liquid=debug` in the address for people who are not owners); owner powers through it still ask the owner (unless `ownerApi: 'trusted'`); its shape may change between versions. Use `Liquid.session`, `Liquid.adminPause` and `Liquid.approvals()` in apps. */
  readonly core: {
    state: { session: LiquidSession | null; features: NonNullable<LiquidSession['features']>; brand: LiquidSession['brand']; adminPause: LiquidSession['paused']; notifications: LiquidNotification[]; [key: string]: unknown };
    settings: LiquidOptions & Record<string, unknown>;
    api: { readonly signedIn: boolean; get<T = any>(path: string): Promise<T>; post<T = any>(path: string, body?: unknown): Promise<T>; put<T = any>(path: string, body?: unknown): Promise<T>; patch<T = any>(path: string, body?: unknown): Promise<T>; del<T = any>(path: string): Promise<T> };
    [key: string]: unknown;
  } | null | undefined;
}

export declare const Liquid: LiquidApi;
export default Liquid;
export declare function serverFromScriptSrc(src: string, base?: string): string | null;

declare global {
  interface Window {
    Liquid?: LiquidApi;
    liquidSettings?: LiquidOptions;
    liquidQueue?: LiquidQueueItem[] | { push(...items: LiquidQueueItem[]): number };
  }
}
