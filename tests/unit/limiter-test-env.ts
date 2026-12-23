// Imported FIRST by limiter-fail-closed.spec.ts. lib/auth.ts refuses to load
// without a JWT_SECRET, and imports run before anything else in a file.
// Never overrides a real value.
process.env.JWT_SECRET ??= "unit-test-secret-that-is-long-enough-for-hs256"
