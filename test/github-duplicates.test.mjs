import test from "node:test";
import assert from "node:assert/strict";
import { isPreviouslyDeliveredSquash } from "../dist/github-duplicates.js";

test("suppresses a squash notification after every PR source commit reached that chat", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return new Response(JSON.stringify(url.endsWith("/pulls")
      ? [{ number: 244, merged_at: "2026-12-23T06:00:00Z", merge_commit_sha: "squash", commits: 2 }]
      : [{ sha: "source-one" }, { sha: "source-two" }]), { status: 200 });
  };
  const base = { repository: "Luden-Labs-Ltd/bgu-entrepreneurship", ref: "refs/heads/main", sha: "squash", token: "test-token", fetchImpl };
  assert.equal(await isPreviouslyDeliveredSquash({ ...base, wasDelivered: (sha) => ["source-one", "source-two"].includes(sha) }), true);
  assert.equal(calls.length, 2);
  assert.equal(await isPreviouslyDeliveredSquash({ ...base, wasDelivered: (sha) => sha === "source-one" }), false);
  assert.equal(await isPreviouslyDeliveredSquash({ ...base, ref: "refs/heads/feature", wasDelivered: () => true }), false);
});

test("keeps the main commit when PR metadata cannot prove duplication", async () => {
  const base = { repository: "Luden-Labs-Ltd/example", ref: "refs/heads/main", sha: "squash", token: "test-token", wasDelivered: () => true };
  assert.equal(await isPreviouslyDeliveredSquash({ ...base, fetchImpl: async () => new Response("failure", { status: 503 }) }), false);
  assert.equal(await isPreviouslyDeliveredSquash({ ...base, fetchImpl: async () => new Response(JSON.stringify([{ number: 1, merged_at: "now", merge_commit_sha: "other", commits: 2 }]), { status: 200 }) }), false);
});
