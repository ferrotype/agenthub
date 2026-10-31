// Compatibility entry point: the hub lives in server/core/hub.mjs (docs/refactor-plan-module-boundaries.md).
// `node server/hub.mjs` keeps working for services and scripts that start it this way; this file does nothing else.
import './core/hub.mjs';
