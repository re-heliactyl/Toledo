"use strict";

// Ensure TypeScript CommonJS loader is registered even in standalone test scripts
if (!require.extensions[".ts"]) {
  require("tsx/cjs");
}

const skyportModule = require("./skyport.ts");
const adaptersModule = require("./skyportAdapters.ts");

module.exports = {
  ...skyportModule,
  ...adaptersModule,
};
