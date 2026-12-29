import { createTtlCache } from "./cache.mjs";

export function createProfileClient({
  fetchProfile,
  ttlMs = 60000,
  maxEntries = 100,
  now = () => Date.now(),
} = {}) {
  if (typeof fetchProfile !== "function") {
    throw new TypeError("fetchProfile must be a function");
  }
  const cache = createTtlCache({ ttlMs, maxEntries, now });
  return {
    async getProfile(userId) {
      if (typeof userId !== "string" || userId.trim() === "") {
        throw new TypeError("userId must be a non-empty string");
      }
      return cache.getOrLoad(userId, () => fetchProfile(userId));
    },
    invalidateProfile(userId) {
      cache.invalidate(userId);
    },
    clearProfiles() {
      cache.clear();
    },
  };
}
