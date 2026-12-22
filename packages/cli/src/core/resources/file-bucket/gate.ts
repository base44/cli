/**
 * Bucket files and upload warnings roll out independently of the versions API.
 * When disabled, even invalid files must leave existing commands unaffected.
 */
export function fileBucketsEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env.BASE44_FILE_BUCKETS;
  return value === "1" || value === "true";
}
