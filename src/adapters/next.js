// Next.js adapter. In app/layout.tsx:
//   import { LiquidScript, signLiquidToken } from 'useliquid/next'
//   <LiquidScript project="my-app" token={await signLiquidToken(session.user)} />
import { createElement } from 'react';
// next/script.js, with its extension: Node's ESM loader, webpack 5 and rspack ("fully specified") need it, since Next
// has no exports map; Next's own bundler resolves it to the same module.
import Script from 'next/script.js';

// Every data-* option of the script tag is a prop here (camelCase): shortcut, identity, credentials, accent, lang,
// exclude, orb, widget, fonts, network, zIndex, lockPosition, labels, trustedTypes, apiOrigins, auto, disabled, bots,
// csp, recordable. A nonce is passed on for strict Content-Security-Policies.
const PASS = ['position', 'theme', 'shortcut', 'identity', 'credentials', 'accent', 'lang', 'orb', 'widget', 'fonts', 'network', 'zIndex', 'lockPosition', 'trustedTypes', 'repairSnapshots', 'frames', 'auto', 'disabled', 'bots', 'csp', 'recordable', 'container', 'dir', 'csrf', 'reloadWhenOutdated'];
const attr = (k) => `data-${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;

export function LiquidScript({ server = process.env.NEXT_PUBLIC_LIQUID_SERVER || 'http://localhost:4400', project, user, token, nonce, exclude, apiOrigins, labels, strategy = 'afterInteractive', ...rest }) {
  const props = { src: `${String(server).replace(/\/$/, '')}/liquid.js`, strategy, 'data-project': project, 'data-server': String(server).replace(/\/$/, '') };
  if (token) props['data-token'] = token;
  else if (user && user.id) { props['data-user-id'] = user.id; if (user.name) props['data-user-name'] = user.name; if (user.email) props['data-user-email'] = user.email; if (user.tenant) props['data-user-tenant'] = user.tenant; }
  for (const k of PASS) if (rest[k] !== undefined && rest[k] !== null) props[attr(k)] = String(rest[k]);
  if (exclude) props['data-exclude'] = [].concat(exclude).join(',');
  if (apiOrigins) props['data-api-origins'] = [].concat(apiOrigins).join(',');
  if (labels) props['data-labels'] = JSON.stringify(labels);
  if (nonce) props.nonce = nonce;
  return createElement(Script, props);
}

// Server-side only: signs the current user so Liquid can trust who they are (identity.mode "signed"). WebCrypto, so it
// works in the Node.js runtime, the Edge runtime and middleware alike (node:crypto and Buffer don't exist on the edge).
// Loaded lazily so a client component that imports LiquidScript never pulls the signing code into the browser bundle.
export async function signLiquidToken(user, secret = process.env.LIQUID_SECRET, options) {
  if (!user) return undefined;
  const { signUserToken } = await import('./edge.js');
  return signUserToken(user, secret, options);
}
