import { describe, expect, it } from "vitest";
import { createSecretMask } from "../../src/core/exec/mask-output.js";

const TOKEN = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhQGIuYyJ9.c2lnbmF0dXJl";

function written(chunks: string[]): { early: string; all: Promise<string> } {
  const mask = createSecretMask([TOKEN, ""]);
  let output = "";
  mask.on("data", (data: Buffer) => {
    output += data.toString();
  });
  const all = new Promise<string>((resolve) =>
    mask.on("end", () => resolve(output)),
  );
  for (const chunk of chunks) {
    mask.write(Buffer.from(chunk));
  }
  const early = output;
  mask.end();
  return { early, all };
}

describe("createSecretMask", () => {
  it("masks a token split across chunks", async () => {
    const { all } = written([
      `headers: { Authorization: 'Bearer ${TOKEN.slice(0, 30)}`,
      `${TOKEN.slice(30)}' }\n`,
    ]);

    expect(await all).toBe("headers: { Authorization: 'Bearer [REDACTED]' }\n");
  });

  it("shows a prompt without a newline before the script ends", () => {
    const { early } = written(["Continue? [y/N] "]);

    expect(early).toBe("Continue? [y/N] ");
  });

  it("keeps a character whose bytes span two chunks", async () => {
    const bytes = Buffer.from("café ✓\n");
    const mask = createSecretMask([TOKEN]);
    let output = "";
    mask.on("data", (data: Buffer) => {
      output += data.toString();
    });
    const done = new Promise((resolve) => mask.on("end", resolve));
    mask.write(bytes.subarray(0, 4));
    mask.write(bytes.subarray(4));
    mask.end();
    await done;

    expect(output).toBe("café ✓\n");
  });
});
