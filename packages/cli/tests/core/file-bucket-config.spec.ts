import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  readAllFileBuckets,
  readFileBucketSources,
} from "../../src/core/resources/file-bucket/config.js";

const CONTRACTS = `// base44/file-buckets/Contracts.jsonc
{
  "name": "Contracts",
  "rls": {
    "create": { "user_condition": { "role": "staff" } },
    "read":   { "created_by_id": "{{user.id}}" },
    "update": { "created_by_id": "{{user.id}}" },
    "delete": { "user_condition": { "role": "admin" } },
  },
}
`;

describe("file-bucket config", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "file-buckets-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads a bucket file, keeping its text exactly as written", async () => {
    // Given
    await writeFile(join(dir, "Contracts.jsonc"), CONTRACTS);

    // When
    const buckets = await readAllFileBuckets(dir);

    // Then
    expect(buckets).toEqual([
      {
        name: "Contracts",
        definition: {
          name: "Contracts",
          rls: {
            create: { user_condition: { role: "staff" } },
            read: { created_by_id: "{{user.id}}" },
            update: { created_by_id: "{{user.id}}" },
            delete: { user_condition: { role: "admin" } },
          },
        },
        raw: CONTRACTS,
      },
    ]);
  });

  it("accepts a bucket with no rls, and leaves rule values to the platform", async () => {
    // Given
    await writeFile(join(dir, "Open.jsonc"), '{ "name": "Open" }');
    await writeFile(
      join(dir, "Odd.jsonc"),
      // Not a valid rule; the platform judges rules, so the CLI does not.
      '{ "name": "Odd", "rls": { "read": "anything" } }',
    );

    // When
    const buckets = await readAllFileBuckets(dir);

    // Then
    expect(buckets.map((b) => b.definition)).toEqual([
      { name: "Odd", rls: { read: "anything" } },
      { name: "Open" },
    ]);
  });

  it("refuses a bucket whose name is not its file name", async () => {
    await writeFile(join(dir, "Contracts.jsonc"), '{ "name": "Invoices" }');

    await expect(readAllFileBuckets(dir)).rejects.toThrow(
      /must equal its file name, "Contracts"/,
    );
  });

  it("refuses a top-level key the platform does not accept", async () => {
    await writeFile(
      join(dir, "Contracts.jsonc"),
      '{ "name": "Contracts", "folder": "x" }',
    );

    await expect(readAllFileBuckets(dir)).rejects.toThrow(/folder/);
  });

  it("refuses an rls key other than create, read, update and delete", async () => {
    await writeFile(
      join(dir, "Contracts.jsonc"),
      '{ "name": "Contracts", "rls": { "write": true } }',
    );

    await expect(readAllFileBuckets(dir)).rejects.toThrow(/write/);
  });

  it("refuses a file that is not JSONC, naming it", async () => {
    await writeFile(join(dir, "Broken.jsonc"), "{ name: ");

    await expect(readAllFileBuckets(dir)).rejects.toThrow(/Broken\.jsonc/);
  });

  it("reads a blank file as no bucket, but still hands its text to the version lane", async () => {
    // A blank file deletes a bucket on the platform; it is not an error there.
    await writeFile(join(dir, "Gone.jsonc"), "  \n");

    expect(await readAllFileBuckets(dir)).toEqual([]);
    expect(await readFileBucketSources(dir)).toEqual({ Gone: "  \n" });
  });

  it("takes only .jsonc files directly in the folder", async () => {
    // Given
    await writeFile(join(dir, "Contracts.jsonc"), CONTRACTS);
    await writeFile(join(dir, "Legacy.json"), '{ "name": "Legacy" }');
    await writeFile(join(dir, "notes.md"), "x");
    await mkdir(join(dir, "nested"));
    await writeFile(join(dir, "nested", "Deep.jsonc"), '{ "name": "Deep" }');

    // When
    const sources = await readFileBucketSources(dir);

    // Then
    expect(sources).toEqual({ Contracts: CONTRACTS });
  });

  it("reads a missing folder as no buckets", async () => {
    const missing = join(dir, "absent");

    expect(await readFileBucketSources(missing)).toEqual({});
    expect(await readAllFileBuckets(missing)).toEqual([]);
  });
});
