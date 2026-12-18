#!/usr/bin/env node
// Fails when client source reads the wall clock or randomness directly.
//
// The client runs on SyncRuntime (@stratasync/core) so the conformance driver
// and the convergence simulator can drive time and ids. oxlint enforces the
// timer half (no-restricted-globals on setTimeout/setInterval); it has no
// no-restricted-syntax or no-restricted-properties, so this scan covers the
// rest. Usage: node scripts/check-runtime-seam.mjs [files...]
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import ts from "typescript";

const ROOT = "packages/client/src";
const BANNED = {
  "Date.now": "runtime.now()",
  "Math.random": "runtime.newId()",
  "crypto.randomUUID": "runtime.newId()",
  "performance.now": "runtime.now()",
};

const walk = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return walk(path);
    }
    return /\.tsx?$/.test(name) ? [path] : [];
  });

const args = process.argv.slice(2);
const files = (args.length > 0 ? args : walk(ROOT)).filter(
  (file) => file.startsWith(`${ROOT}/`) && /\.tsx?$/.test(file)
);

const failures = [];
for (const file of files) {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true
  );
  const visit = (node) => {
    let found = null;
    if (ts.isPropertyAccessExpression(node)) {
      const key = `${node.expression.getText(source)}.${node.name.text}`;
      if (key in BANNED) {
        found = `${key} -> use ${BANNED[key]}`;
      }
    } else if (
      ts.isNewExpression(node) &&
      node.expression.getText(source) === "Date" &&
      (node.arguments?.length ?? 0) === 0
    ) {
      found = "new Date() -> use new Date(runtime.now())";
    }
    if (found) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart());
      failures.push(`${file}:${line + 1}: ${found}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

if (failures.length > 0) {
  console.error(failures.join("\n"));
  console.error(
    "\nClient code reads time and ids through SyncRuntime (ctx.runtime / options.runtime), so the conformance driver's fake clock and the simulator stay deterministic. See SyncRuntime in @stratasync/core."
  );
  process.exit(1);
}
