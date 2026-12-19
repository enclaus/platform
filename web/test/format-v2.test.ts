// Format v2 (X-Wing) is required for new sealed data since 2026-12-15 (lib/api.ts requireFormatV2).
// Real boxes of both formats, so the rule is checked against what the SDK and browser produce.
import { describe, expect, it } from "vitest";
import { generateKeyPair, generateXWingKeyPair, seal, sealTo } from "@enclaus/core";
import { ApiError, checkBox, requireFormatV2 } from "../lib/api.ts";

describe("format v2 required for new sealed data", () => {
  it("accepts an X-Wing box and refuses a v1 box with a 400 that says how to fix it", async () => {
    const v1 = await generateKeyPair();
    const v2 = await generateXWingKeyPair();
    const newBox = await checkBox(await sealTo("terms", v2.publicKey, "task-terms:x"), [v1.publicKey, v2.publicKey], "terms for the arbiter");
    expect(() => requireFormatV2(newBox.box, "terms for the arbiter")).not.toThrow();

    const oldBox = await checkBox(await seal("terms", v1.publicKey, "task-terms:x"), [v1.publicKey, v2.publicKey], "terms for the arbiter");
    let refusal: unknown;
    try {
      requireFormatV2(oldBox.box, "terms for the arbiter");
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ApiError);
    expect((refusal as ApiError).status).toBe(400);
    expect((refusal as ApiError).message).toMatch(/^terms for the arbiter uses sealing format v1.*0\.5\.0 or later/);
  });
});
