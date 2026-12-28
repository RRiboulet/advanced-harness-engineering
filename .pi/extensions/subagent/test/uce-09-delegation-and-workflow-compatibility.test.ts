// Compatibility/discovery entry: cases live at authorization/uce-09-delegation-and-workflow-compatibility.test.ts.
// Enable Node's compile cache before loading the moved modules so
// repeated process-per-file runs reuse compiled module code.
import { enableCompileCache } from "node:module";
enableCompileCache();
await import("./authorization/uce-09-delegation-and-workflow-compatibility.test.ts");
