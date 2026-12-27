import assert from "node:assert/strict";
import test from "node:test";
import { isPrivateIp, looksLikePublicHttpUrl } from "../../../src/workflow/infra/runtime/public-url.js";

test("looksLikePublicHttpUrl / isPrivateIp shared helpers", () => {
  assert.equal(looksLikePublicHttpUrl("https://example.com"), true);
  assert.equal(looksLikePublicHttpUrl("file:///etc/passwd"), false);
  assert.equal(looksLikePublicHttpUrl("http://127.0.0.1"), false);
  assert.equal(looksLikePublicHttpUrl("http://localhost"), false);
  assert.equal(isPrivateIp("10.1.2.3"), true);
  assert.equal(isPrivateIp("100.64.1.1"), true); // CGNAT
  assert.equal(isPrivateIp("8.8.8.8"), false);
  assert.equal(isPrivateIp("fc00::1"), true); // ULA
  assert.equal(isPrivateIp("fe80::1"), true); // link-local
  assert.equal(isPrivateIp("2001:4860:4860::8888"), false);
});
