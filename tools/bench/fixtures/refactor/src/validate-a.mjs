function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export function normalizeNameA(value) {
  return isNonEmptyString(value) ? value.trim().toUpperCase() : "";
}
