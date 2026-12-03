const authSessionInvalidationListeners = new Set<(userId?: number) => void>();
const rolePolicyInvalidationListeners = new Set<(roleId?: number) => void>();
let authSessionCacheTestOverride: boolean | null = null;

export function isAuthSessionCacheEnabled(): boolean {
  if (authSessionCacheTestOverride !== null) return authSessionCacheTestOverride;
  return (
    process.env.NODE_ENV !== "test" &&
    !process.env.VITEST &&
    !process.env.NODE_TEST_CONTEXT
  );
}

export function setAuthSessionCacheTestOverride(enabled: boolean | null): void {
  authSessionCacheTestOverride = enabled;
  invalidateAuthSessionCache();
}

export function onAuthSessionCacheInvalidate(
  listener: (userId?: number) => void,
): () => void {
  authSessionInvalidationListeners.add(listener);
  return () => {
    authSessionInvalidationListeners.delete(listener);
  };
}

export function invalidateAuthSessionCache(userId?: number): void {
  for (const listener of Array.from(authSessionInvalidationListeners)) {
    listener(userId);
  }
}

export function onRolePolicyCacheInvalidate(
  listener: (roleId?: number) => void,
): () => void {
  rolePolicyInvalidationListeners.add(listener);
  return () => {
    rolePolicyInvalidationListeners.delete(listener);
  };
}

export function invalidateRolePolicyCache(roleId?: number): void {
  for (const listener of Array.from(rolePolicyInvalidationListeners)) {
    listener(roleId);
  }
}
