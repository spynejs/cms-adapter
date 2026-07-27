// --- Spyne Enterprise Preload — DEPRECATED (no-op) ---
//
// First-generation EDET applier: it waited for __webpack_require__, read a
// whole-file enterprise module from window.SpyneEnterpriseCode (or the
// registry via loadEDET), executed it as CommonJS, and swapped the
// DomElementTemplate entry in the webpack module cache.
//
// Retired because:
//   - The enterprise surface is now ONE method (formatTemplateForProxyData),
//     delivered via the token `edet` claim and registered through
//     SpyneAppProperties.setCMSProxyMethod() by the @spynejs/cms plugin —
//     there is no module to swap.
//   - Post-hoc webpack cache swaps do not rebind already-destructured ESM
//     imports, so the swap was unreliable even for its own generation.
//   - Nothing injects this file anymore (verified: no build config, HTML
//     template, or DefinePlugin references it).
//
// Kept as a no-op so any stale script tag or require() keeps working.
// Remove freely.

const { loadEDET } = require("../utils/load-edet.js");

// no-op: superseded by the @spynejs/cms plugin's setCMSProxyMethod path
loadEDET();
