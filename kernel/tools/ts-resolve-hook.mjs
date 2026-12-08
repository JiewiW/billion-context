// Local test-runner shim: the kernel sources are .ts but every intra-package
// import spells the emitted ".js" specifier (ESM/TS convention). Node's native
// type stripping does not rewrite those, so plain `node --test` dies with
// ERR_MODULE_NOT_FOUND on the first `../src/compress.js`.
//
// This hook maps a ".js" specifier onto its ".ts" sibling when — and only when
// — the .ts file actually exists and the .js one does not. No network, no
// dependency install: registered via `node --import`.
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register(
  "data:text/javascript," +
    encodeURIComponent(`
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith(".js")) {
    try {
      const resolved = await nextResolve(specifier, context);
      return resolved;
    } catch (err) {
      if (err?.code !== "ERR_MODULE_NOT_FOUND") throw err;
      const tsSpecifier = specifier.slice(0, -3) + ".ts";
      const tsResolved = await nextResolve(tsSpecifier, context);
      return tsResolved;
    }
  }
  return nextResolve(specifier, context);
}
`),
  pathToFileURL(import.meta.filename),
);
