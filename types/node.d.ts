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
/** Email, tenant and name are decoded (non-ASCII values travel as UTF-8'' plus percent-encoding (RFC 8187) and are covered by the v3 signature). */
export interface LiquidPerson { userId: string; email?: string | null; tenant?: string | null; name?: string | null; requestId?: string | null; v2?: boolean; v3?: boolean }
type HeadersLike = Record<string, string | string[] | undefined> | { get(name: string): string | null };

/** An HS256 token the browser passes as data-token. secret defaults to LIQUID_SECRET. */
export declare function signUserToken(user: SignUser, secret?: string, options?: { expiresIn?: number }): string;
/** The person when the request really came from your Liquid server, else null. Accepts Fetch Headers too. */
/** With method and path, v3 counts, and v2 (Liquid 0.4) unless the request carries a request id; minVersion: 3 once every Liquid server is 0.5 or later. */
export declare function verifyLiquidRequest(headers: HeadersLike, rawBody?: string | Uint8Array, secret?: string | string[], options?: { method?: string | null; path?: string | null; minVersion?: 2 | 3 }): LiquidPerson | null;
/** Express/Connect middleware: sets req.liquidUser and req.liquidPerson, or answers 401. */
export declare function liquidCapability(secret?: string | string[], options?: { minVersion?: 2 | 3 }): (req: any, res: any, next: (err?: unknown) => void) => void;
