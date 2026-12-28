// Compatibility entry; smoke lives at runtime/worker-startup-smoke.ts.
// Enable Node's compile cache before loading the moved modules so
// repeated process-per-file runs reuse compiled module code.
import { enableCompileCache } from "node:module";
enableCompileCache();
await import("./runtime/worker-startup-smoke.ts");
