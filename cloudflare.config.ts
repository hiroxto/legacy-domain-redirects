import { defineConfig } from "cf/config";

import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "legacy-domain-redirects",
    compatibilityDate: "2026-11-03",
    entrypoint,
    domains: [
      "www.hiroxto.net",
      "utils.hiroxto.net",
    ],
    observability: {
      logs: {
        enabled: true,
        invocationLogs: true,
      },
    },
  },
});
