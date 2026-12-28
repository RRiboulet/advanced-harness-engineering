// Compatibility/discovery entry: cases live at runtime/scheduling-plan-characterization.test.ts.
// Enable Node's compile cache before loading the moved modules so
// repeated process-per-file runs reuse compiled module code.
import { enableCompileCache } from "node:module";
enableCompileCache();
await import("./runtime/scheduling-plan-characterization.test.ts");
