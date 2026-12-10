// useliquid/edge: the host-app helpers on WebCrypto, for Edge runtimes (Next.js middleware, Vercel Edge, Cloudflare
// Workers, Deno, Bun). Everything is asynchronous: always await.
import type { SignUser, LiquidPerson } from './node.js';

type HeadersLike = Record<string, string | string[] | undefined> | { get(name: string): string | null };

/** An HS256 token the browser passes as data-token. secret defaults to LIQUID_SECRET where process.env exists. */
export declare function signUserToken(user: SignUser, secret?: string, options?: { expiresIn?: number }): Promise<string>;
/** The person when the request really came from your Liquid server, else null. */
export declare function verifyLiquidSignature(headers: HeadersLike, rawBody?: string | Uint8Array, secret?: string | string[] | null, options?: { method?: string | null; path?: string | null; maxAgeMs?: number; minVersion?: 2 | 3 }): Promise<LiquidPerson | null>;
/** Reads and checks a whole Fetch Request; resolves to the person and the raw body, or null. */
export declare function liquidRequest(request: Request, options?: { secret?: string | string[] | null; path?: string | null; maxAgeMs?: number; minVersion?: 2 | 3 }): Promise<(LiquidPerson & { body: string }) | null>;
