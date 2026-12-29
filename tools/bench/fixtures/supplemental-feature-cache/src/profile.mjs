export function createProfileClient({ fetchProfile }) {
  if (typeof fetchProfile !== "function") {
    throw new TypeError("fetchProfile must be a function");
  }
  return {
    async getProfile(userId) {
      if (typeof userId !== "string" || userId.trim() === "") {
        throw new TypeError("userId must be a non-empty string");
      }
      return fetchProfile(userId);
    },
  };
}
