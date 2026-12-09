type ReactElement = any;
import type { LiquidOptions, LiquidUser } from './client.js';
import type { SignUser } from './node.js';

export interface LiquidScriptProps extends Omit<LiquidOptions, 'user' | 'token' | 'exclude' | 'apiOrigins'> {
  server?: string;
  project?: string;
  user?: LiquidUser | null;
  token?: string | null;
  nonce?: string;
  exclude?: string | string[];
  apiOrigins?: string | string[];
  strategy?: 'beforeInteractive' | 'afterInteractive' | 'lazyOnload';
}
/** The Liquid script tag for the Next.js App or Pages Router. */
export declare function LiquidScript(props: LiquidScriptProps): ReactElement;
/** Server-side only: a signed token for the current person (undefined when there is none). */
export declare function signLiquidToken(user: SignUser | null | undefined, secret?: string, options?: { expiresIn?: number }): Promise<string | undefined>;
