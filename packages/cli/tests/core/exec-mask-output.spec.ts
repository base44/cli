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

  it.each([
    ["a character split across chunks", Buffer.from("café ✓\n")],
    ["bytes that are not UTF-8", Buffer.from([0x00, 0x80, 0xff, 0xc3, 0x0a])],
  ])("passes %s through unchanged", async (_name, bytes) => {
    const mask = createSecretMask([TOKEN]);
    const output: Buffer[] = [];
    mask.on("data", (data: Buffer) => output.push(data));
    const done = new Promise((resolve) => mask.on("end", resolve));
    mask.write(bytes.subarray(0, 4));
    mask.write(bytes.subarray(4));
    mask.end();
    await done;

    expect(Buffer.concat(output)).toEqual(bytes);
  });
});
