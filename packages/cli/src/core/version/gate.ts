const VERSIONS_API_ENV = "BASE44_VERSIONS_API";

/**
 * Internal gate for the versions lane, not user-facing yet. With it off
 * `publish` and `versions` are not registered at all, so they are absent from
 * `--help` rather than half-integrated commands a user can stumble into.
 *
 * Not `BASE44_DEPLOYMENTS_API`: that selects the legacy transport for
 * `site deploy` and the sandbox already sets it, so one var would tie the two
 * lanes together.
 */
export function versionsApiEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env[VERSIONS_API_ENV];
  return value === "1" || value === "true";
}

const FILE_BUCKETS_ENV = "BASE44_FILE_BUCKETS";

/**
 * Whether a version declares the app's file buckets. Off by default because the
 * platform that ships today forbids unknown fields on declare, so a `file_buckets`
 * it does not know is a 422 for every publish (base44-dev/apper#45263 adds it).
 * On, the field is always sent, `{}` for an app with none.
 *
 * Its own switch rather than riding `BASE44_VERSIONS_API`: the lane is already
 * live for the build sandbox, and turning buckets on there must wait for the
 * platform side to deploy.
 */
export function fileBucketsDeclared(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env[FILE_BUCKETS_ENV];
  return value === "1" || value === "true";
}
