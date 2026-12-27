// Compatibility/discovery entry: cases live at runtime/runtime-usage-review-regressions.test.ts.
// Enable Node's compile cache before loading the moved modules so
// repeated process-per-file runs reuse compiled module code.
import { enableCompileCache } from "node:module";
enableCompileCache();
await import("./runtime/runtime-usage-review-regressions.test.ts");
