import fs from "node:fs";

const cfg = JSON.parse(fs.readFileSync("config.local.json", "utf8"));
if (cfg.project !== "acme" || cfg.retries !== 3) {
  console.error("setup incomplete");
  process.exit(1);
}
console.log("setup ok");
