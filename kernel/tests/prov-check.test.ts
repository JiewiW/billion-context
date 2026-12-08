import { test } from "node:test";
import assert from "node:assert/strict";
import { collectUserVerbatimIds, isUserVerbatimProvenance } from "../src/prune.ts";
import { isQuoteFidelitySource } from "../src/compress.ts";

test("fail-closed: no tag is NOT protected", () => {
  assert.equal(isUserVerbatimProvenance(undefined), false);
});
test("explicit user-turn IS protected", () => {
  assert.equal(isUserVerbatimProvenance("user-turn"), true);
  assert.equal(isUserVerbatimProvenance("user-material"), true);
});
test("host-injected rows are NOT protected", () => {
  for (const p of ["host-policy","host-content","engine-metadata","checkpoint","relay"] as const) {
    assert.equal(isUserVerbatimProvenance(p), false, p);
  }
});
test("collectUserVerbatimIds only collects tagged user rows", () => {
  const ids = collectUserVerbatimIds([
    { id: "a", role: "user", contentType: "text", provenance: "user-turn" },
    { id: "b", role: "user", contentType: "text" },
    { id: "c", role: "user", contentType: "text", provenance: "host-policy" },
    { id: "d", role: "assistant", contentType: "text" },
  ] as never);
  assert.deepEqual([...ids], ["a"]);
});
test("quote-fidelity gate: no tag skips, user tags apply", () => {
  assert.equal(isQuoteFidelitySource(undefined), false);
  assert.equal(isQuoteFidelitySource("user-turn"), true);
  assert.equal(isQuoteFidelitySource("host-content"), false);
});
