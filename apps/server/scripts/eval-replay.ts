#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { replayCitations } from "../src/eval/index.js";

try {
  const { values } = parseArgs({
    options: {
      report: { type: "string" },
      threshold: { type: "string" },
    },
  });
  if (!values.report) throw new Error("expected --report <path>");
  const report = JSON.parse(await readFile(values.report, "utf8"));
  console.log(
    JSON.stringify(replayCitations(report, values.threshold), null, 2),
  );
} catch (error) {
  const message =
    error instanceof SyntaxError ? "invalid report JSON" : String(error);
  console.error(`eval replay failed: ${message}`);
  process.exitCode = 1;
}
