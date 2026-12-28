// Compatibility/discovery entry: cases live at domain/uce-02-sensitive-classification.test.ts.
// Enable Node's compile cache before loading the moved modules so
// repeated process-per-file runs reuse compiled module code.
import { enableCompileCache } from "node:module";
enableCompileCache();
await import("./domain/uce-02-sensitive-classification.test.ts");
