// Compatibility/discovery entry: cases live at authorization/uce-05-live-policy-and-rejection-suppression.test.ts.
// Enable Node's compile cache before loading the moved modules so
// repeated process-per-file runs reuse compiled module code.
import { enableCompileCache } from "node:module";
enableCompileCache();
await import("./authorization/uce-05-live-policy-and-rejection-suppression.test.ts");
