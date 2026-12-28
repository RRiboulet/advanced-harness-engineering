import { execSync } from "node:child_process";

export function exportReport(name) {
  const out = execSync(`tar -czf /tmp/${name}.tgz reports`).toString();
  return out;
}
