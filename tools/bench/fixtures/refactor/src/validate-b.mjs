function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export function normalizeNameB(value) {
  return isNonEmptyString(value) ? value.trim().toLowerCase() : "";
}
