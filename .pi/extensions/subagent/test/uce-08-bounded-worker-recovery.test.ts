// Compatibility/discovery entry: cases live at runtime/uce-08-bounded-worker-recovery.test.ts.
// Enable Node's compile cache before loading the moved modules so
// repeated process-per-file runs reuse compiled module code.
import { enableCompileCache } from "node:module";
enableCompileCache();
await import("./runtime/uce-08-bounded-worker-recovery.test.ts");
