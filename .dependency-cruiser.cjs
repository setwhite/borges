const path = require("node:path");

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "no-deep-import-across-slices",
      comment: "Import another module only through its public index.ts.",
      severity: "error",
      from: {
        path: "^apps/server/src/(ingestion|indexing|retrieval|agent|eval|interfaces)/",
      },
      to: {
        path: "^apps/server/src/(ingestion|indexing|retrieval|agent|eval|interfaces)/.+",
        pathNot: [
          "^apps/server/src/$1/",
          "^apps/server/src/(ingestion|indexing|retrieval|agent|eval|interfaces)/index\\.ts$",
        ],
      },
    },
    {
      name: "ingestion-and-retrieval-independent",
      comment:
        "Share mirror paths through storage, not the read or write service.",
      severity: "error",
      from: { path: "^apps/server/src/(ingestion|retrieval)/" },
      to: {
        path: "^apps/server/src/(ingestion|retrieval)/",
        pathNot: "^apps/server/src/$1/",
      },
    },
    {
      name: "interfaces-no-direct-storage-or-indexing",
      comment:
        "Protocol adapters must call services, never storage or indexing directly.",
      severity: "error",
      from: {
        path: "^apps/server/src/interfaces/",
      },
      to: {
        path: "^apps/server/src/(storage|indexing)/",
      },
    },
  ],
  options: {
    doNotFollow: {
      path: "node_modules",
    },
    tsConfig: {
      fileName: path.resolve(__dirname, "apps/server/tsconfig.json"),
    },
  },
};
