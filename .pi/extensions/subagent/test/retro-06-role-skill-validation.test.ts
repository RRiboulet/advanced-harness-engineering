// Compatibility/discovery entry: cases live at domain/retro-06-role-skill-validation.test.ts.
// Enable Node's compile cache before loading the moved modules so
// repeated process-per-file runs reuse compiled module code.
import { enableCompileCache } from "node:module";
enableCompileCache();
await import("./domain/retro-06-role-skill-validation.test.ts");
