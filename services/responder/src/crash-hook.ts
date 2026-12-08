// The crash drill's hook is read only when NODE_ENV is exactly "test".
export function crashHook(env: Record<string, string | undefined>): string | undefined {
  return env.NODE_ENV === 'test' ? env.RESPONDER_TEST_CRASH_AFTER : undefined;
}
