// Next.js adapter. In app/layout.tsx:
//   import { LiquidScript } from 'useliquid/next'
//   <LiquidScript project="my-app" token={await signLiquidToken(session.user)} />
import { createElement } from 'react';
import Script from 'next/script';
import { signUserToken } from './node.js';

export function LiquidScript({ server = process.env.NEXT_PUBLIC_LIQUID_SERVER || 'http://localhost:4400', project, user, token, position, theme }) {
  const props = { src: `${String(server).replace(/\/$/, '')}/liquid.js`, strategy: 'afterInteractive', 'data-project': project };
  if (token) props['data-token'] = token;
  else if (user && user.id) { props['data-user-id'] = user.id; if (user.name) props['data-user-name'] = user.name; if (user.email) props['data-user-email'] = user.email; }
  if (position) props['data-position'] = position;
  if (theme) props['data-theme'] = theme;
  return createElement(Script, props);
}

// Server-side only: signs the current user so Liquid can trust who they are (identity.mode "signed").
export async function signLiquidToken(user, secret = process.env.LIQUID_SECRET, options) {
  if (!user) return undefined;
  return signUserToken(user, secret, options);
}
