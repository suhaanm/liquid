// Server-side helpers for your own backend: sign people for Liquid, verify Liquid's signed calls.

export interface SignUser {
  id: string;
  name?: string;
  email?: string;
  owner?: boolean;
  tenant?: string;
  /** Extra claims (customer_id, roles…) for owner rules and data connector scoping. */
  claims?: Record<string, unknown>;
}
export interface LiquidPerson { userId: string; email?: string | null; tenant?: string | null; name?: string | null; v2?: boolean }
type HeadersLike = Record<string, string | string[] | undefined> | { get(name: string): string | null };

/** An HS256 token the browser passes as data-token. secret defaults to LIQUID_SECRET. */
export declare function signUserToken(user: SignUser, secret?: string, options?: { expiresIn?: number }): string;
/** The person when the request really came from your Liquid server, else null. Accepts Fetch Headers too. */
export declare function verifyLiquidRequest(headers: HeadersLike, rawBody?: string, secret?: string | string[], options?: { method?: string | null; path?: string | null }): LiquidPerson | null;
/** Express/Connect middleware: sets req.liquidUser and req.liquidPerson, or answers 401. */
export declare function liquidCapability(secret?: string | string[]): (req: any, res: any, next: (err?: unknown) => void) => void;
