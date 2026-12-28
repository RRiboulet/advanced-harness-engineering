// Compatibility/discovery entry: cases live at adapters/tool-adapters.test.ts.
// Enable Node's compile cache before loading the moved modules so
// repeated process-per-file runs reuse compiled module code.
import { enableCompileCache } from "node:module";
enableCompileCache();
await import("./adapters/tool-adapters.test.ts");
