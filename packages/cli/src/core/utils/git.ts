import { execa } from "execa";

/** Abbreviated or full commit hash — the same pattern the server validates. */
const GIT_HASH_PATTERN = /^[a-fA-F0-9]{7,64}$/;

export function isGitCommitHash(value: string): boolean {
  return GIT_HASH_PATTERN.test(value);
}

/** The checked-out branch; undefined when HEAD is detached or outside a git checkout. */
export async function readGitBranch(cwd: string): Promise<string | undefined> {
  const head = await execa("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd,
    reject: false,
  });
  return head.exitCode === 0 && head.stdout !== "HEAD"
    ? head.stdout
    : undefined;
}

/** Whether `cwd` is inside a git work tree (false when git is missing, too). */
export async function isInsideGitWorkTree(cwd: string): Promise<boolean> {
  const result = await execa("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd,
    reject: false,
  });
  return result.exitCode === 0 && result.stdout.trim() === "true";
}

/**
 * Turn `cwd` into a new git repository whose first commit holds everything in
 * it (minus what its .gitignore excludes), and return that commit's hash.
 *
 * Commits as the user's own git identity; where none is configured, as a
 * stand-in one set for this commit alone, so a machine without git config
 * (a CI runner, a fresh container) still gets its first commit.
 */
export async function initRepositoryWithCommit(
  cwd: string,
  message: string,
): Promise<string> {
  await execa("git", ["init", "--quiet"], { cwd });
  await execa("git", ["add", "--all"], { cwd });
  const email = await execa("git", ["config", "user.email"], {
    cwd,
    reject: false,
  });
  const identity =
    email.exitCode === 0 && email.stdout.trim()
      ? []
      : ["-c", "user.name=Base44 CLI", "-c", "user.email=cli@base44.com"];
  await execa(
    "git",
    [...identity, "commit", "--quiet", "--no-verify", "-m", message],
    { cwd },
  );
  const { stdout } = await execa("git", ["rev-parse", "HEAD"], { cwd });
  return stdout.trim();
}
