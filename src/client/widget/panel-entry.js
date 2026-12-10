// The entry of dist/liquid.panel.js. scripts/build.mjs wraps the bundle in
//   window.__liquidPanel(function (__liquidReceive) { "use strict"; …this bundle… });
// so the file's first and only act is to hand liquid.js a function: none of the panel's own code (nor a page script it
// could trip by touching a built-in a page replaced) runs until liquid.js calls it, after checking that the call came
// from the script element it inserted (see load-script.js). Then the panel's mount function goes back through
// __liquidReceive, an argument only liquid.js holds, never through anything a page script can reach.
import { mountPanel } from './panel.js';

// eslint-disable-next-line no-undef
__liquidReceive(mountPanel);
