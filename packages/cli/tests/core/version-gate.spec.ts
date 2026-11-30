import { describe, expect, it } from "vitest";
import {
  fileBucketsDeclared,
  fileBucketsEnabled,
  versionsApiEnabled,
} from "@/core/version/gate.js";

describe("versionsApiEnabled", () => {
  it("is off unless the env var says otherwise", () => {
    expect(versionsApiEnabled({})).toBe(false);
    expect(versionsApiEnabled({ BASE44_VERSIONS_API: "" })).toBe(false);
    expect(versionsApiEnabled({ BASE44_VERSIONS_API: "0" })).toBe(false);
    expect(versionsApiEnabled({ BASE44_VERSIONS_API: "yes" })).toBe(false);
  });

  it("takes the same two values the deployments gate takes", () => {
    expect(versionsApiEnabled({ BASE44_VERSIONS_API: "1" })).toBe(true);
    expect(versionsApiEnabled({ BASE44_VERSIONS_API: "true" })).toBe(true);
  });

  it("is a separate switch from the deployments lane", () => {
    // One var switching both would make them impossible to roll out apart, and
    // the build sandbox already sets BASE44_DEPLOYMENTS_API for the legacy arm.
    expect(versionsApiEnabled({ BASE44_DEPLOYMENTS_API: "1" })).toBe(false);
  });
});

describe("fileBucketsDeclared", () => {
  it("is off unless the env var says otherwise", () => {
    // Today's platform forbids unknown declare fields, so on by default would
    // fail every publish with a 422.
    expect(fileBucketsDeclared({})).toBe(false);
    expect(fileBucketsDeclared({ BASE44_FILE_BUCKETS: "0" })).toBe(false);
    expect(fileBucketsDeclared({ BASE44_FILE_BUCKETS: "yes" })).toBe(false);
  });

  it("takes the same two values the versions gate takes", () => {
    expect(fileBucketsDeclared({ BASE44_FILE_BUCKETS: "1" })).toBe(true);
    expect(fileBucketsDeclared({ BASE44_FILE_BUCKETS: "true" })).toBe(true);
  });

  it("is not turned on by the versions gate", () => {
    expect(fileBucketsDeclared({ BASE44_VERSIONS_API: "1" })).toBe(false);
  });
});

describe("fileBucketsEnabled", () => {
  it("is the one switch behind declare, deploy and the file-buckets commands", () => {
    for (const env of [
      {},
      { BASE44_FILE_BUCKETS: "0" },
      { BASE44_FILE_BUCKETS: "1" },
      { BASE44_FILE_BUCKETS: "true" },
    ]) {
      expect(fileBucketsEnabled(env)).toBe(fileBucketsDeclared(env));
    }
    expect(fileBucketsEnabled({})).toBe(false);
    expect(fileBucketsEnabled({ BASE44_FILE_BUCKETS: "1" })).toBe(true);
  });
});
