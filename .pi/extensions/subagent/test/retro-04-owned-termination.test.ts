// Compatibility/discovery entry: cases live at rpc/retro-04-owned-termination.test.ts.
// Enable Node's compile cache before loading the moved modules so
// repeated process-per-file runs reuse compiled module code.
import { enableCompileCache } from "node:module";
enableCompileCache();
await import("./rpc/retro-04-owned-termination.test.ts");
