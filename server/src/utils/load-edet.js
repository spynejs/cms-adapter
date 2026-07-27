// --- Spyne EDET Loader — DEPRECATED (no-op) ---
//
// This loader belonged to the FIRST generation of the EDET mechanism, where
// the artifact was the ENTIRE dom-element-template.js file executed as a
// CommonJS module and swapped into the webpack module cache. It had two fatal
// mismatches with the current pipeline:
//
//   1. It decoded with atob() only — but the edet claim is base64(gzip(...)),
//      so it always handed gzip bytes to new Function (SyntaxError). This was
//      the "archive won't open" failure.
//   2. Even gunzipped, the payload is now a single bare METHOD
//      (formatTemplateForProxyData), not a module exporting DomElementTemplate,
//      so the module-cache swap could never match.
//
// The one live delivery path is: token `edet` claim -> registry ->
// @spynejs/cms plugin authLocal$AddEdetMethod (atob -> gunzip ->
// `function ${s}` -> new Function) -> SpyneAppProperties.setCMSProxyMethod().
// Builds that compile the enterprise block in prefer their own copy and need
// no delivery at all.
//
// Kept as a no-op so any stale require() keeps working. Remove freely.

async function loadEDET() {
  // no-op: superseded by the @spynejs/cms plugin's setCMSProxyMethod path
}

module.exports = { loadEDET };
