import { Transform } from "node:stream";

const REDACTED = "[REDACTED]";

/**
 * A stream that replaces each secret with `[REDACTED]`, including a secret
 * split across chunks.
 *
 * Only the end of a chunk that could start a secret is held back, so a prompt
 * without a trailing newline still shows at once. Text is handled as latin1,
 * one character per byte, so output in any encoding passes through unchanged.
 */
export function createSecretMask(secrets: string[]): Transform {
  const values = secrets.filter((secret) => secret.length > 0);
  let pending = "";
  const mask = (text: string) =>
    values.reduce(
      (masked, secret) => masked.replaceAll(secret, REDACTED),
      text,
    );
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const text = mask(pending + chunk.toString("latin1"));
      const held = heldLength(text, values);
      pending = text.slice(text.length - held);
      callback(null, Buffer.from(text.slice(0, text.length - held), "latin1"));
    },
    flush(callback) {
      callback(null, Buffer.from(mask(pending), "latin1"));
    },
  });
}

// The length of the longest end of `text` that is the start of a secret.
function heldLength(text: string, secrets: string[]): number {
  let held = 0;
  for (const secret of secrets) {
    const first = Math.max(0, text.length - secret.length + 1);
    for (let start = first; start < text.length - held; start++) {
      if (text[start] === secret[0] && secret.startsWith(text.slice(start))) {
        held = text.length - start;
        break;
      }
    }
  }
  return held;
}
