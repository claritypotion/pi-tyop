import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";

// Node 22 does not strip TypeScript under node_modules. Opt in only for
// this worker's own packaged source files, without inheriting Pi's loader.
const source = new URL("./", import.meta.url);
registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith(source.href) && /^[\w-]+\.ts$/.test(url.slice(source.href.length))) {
      return {
        format: "module",
        shortCircuit: true,
        source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8")),
      };
    }
    return nextLoad(url, context);
  },
});
await import("./spell-worker.ts");
