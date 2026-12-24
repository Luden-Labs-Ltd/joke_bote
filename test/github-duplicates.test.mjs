import test from "node:test";
import assert from "node:assert/strict";
import { deliverGitHubCommitMessages, isPreviouslyDeliveredPullRequestMerge } from "../dist/github-duplicates.js";

test("delivers source before checking its merge in the same push", async () => {
  const delivered = new Set();
  const sent = [];
  const fetchImpl = async (url) => new Response(JSON.stringify(
    url.endsWith("/commits/merge/pulls")
      ? [{ number: 251, merged_at: "2026-12-23T21:43:35Z", merge_commit_sha: "merge", commits: 1 }]
      : url.endsWith("/pulls/251/commits?per_page=100")
        ? [{ sha: "source" }]
        : [],
  ), { status: 200 });
  const failures = await deliverGitHubCommitMessages({
    repository: "Luden-Labs-Ltd/bgu-entrepreneurship",
    ref: "refs/heads/main",
    token: "test-token",
    chatIds: [42],
    messages: [{ sha: "source", text: "source" }, { sha: "merge", text: "merge" }],
    wasDelivered: (sha, chatId) => delivered.has(`${chatId}:${sha}`),
    wasTreeDelivered: () => false,
    markDelivered: (sha, chatId) => { delivered.add(`${chatId}:${sha}`); },
    send: async (_chatId, text) => { sent.push(text); },
    fetchImpl,
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(sent, ["source"]);
});

test("suppresses a squash commit with a tree already announced when PR metadata is unavailable", async () => {
  const base = { repository: "Luden-Labs-Ltd/bgu-entrepreneurship", ref: "refs/heads/main", sha: "squash", mergeTreeSha: "tree-bgu-160", wasDelivered: () => false, fetchImpl: async () => new Response("forbidden", { status: 403 }) };
  assert.equal(await isPreviouslyDeliveredPullRequestMerge({ ...base, wasTreeDelivered: (tree) => tree === "tree-bgu-160" }), true);
  assert.equal(await isPreviouslyDeliveredPullRequestMerge({ ...base, wasTreeDelivered: () => false }), false);
});

test("suppresses a squash notification after every PR source commit reached that chat", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return new Response(JSON.stringify(url.endsWith("/pulls")
      ? [{ number: 244, merged_at: "2026-12-23T06:00:00Z", merge_commit_sha: "squash", commits: 2 }]
      : [{ sha: "source-one" }, { sha: "source-two" }]), { status: 200 });
  };
  const base = { repository: "Luden-Labs-Ltd/bgu-entrepreneurship", ref: "refs/heads/main", sha: "squash", token: "test-token", fetchImpl };
  assert.equal(await isPreviouslyDeliveredPullRequestMerge({ ...base, wasDelivered: (sha) => ["source-one", "source-two"].includes(sha) }), true);
  assert.equal(calls.length, 2);
  assert.equal(await isPreviouslyDeliveredPullRequestMerge({ ...base, wasDelivered: (sha) => sha === "source-one" }), false);
  assert.equal(await isPreviouslyDeliveredPullRequestMerge({ ...base, ref: "refs/tags/release", wasDelivered: () => true }), false);
});

test("keeps the main commit when PR metadata cannot prove duplication", async () => {
  const base = { repository: "Luden-Labs-Ltd/example", ref: "refs/heads/main", sha: "squash", token: "test-token", wasDelivered: () => true };
  assert.equal(await isPreviouslyDeliveredPullRequestMerge({ ...base, fetchImpl: async () => new Response("failure", { status: 503 }) }), false);
  assert.equal(await isPreviouslyDeliveredPullRequestMerge({ ...base, fetchImpl: async () => new Response(JSON.stringify([{ number: 1, merged_at: null, merge_commit_sha: "other", commits: 2 }]), { status: 200 }) }), false);
});

test("suppresses a source branch commit pushed after its PR squash was delivered", async () => {
  const fetchImpl = async () => new Response(JSON.stringify([{ number: 253, merged_at: "2026-12-23T15:08:07Z", merge_commit_sha: "squash", commits: null }]), { status: 200 });
  const base = { repository: "Luden-Labs-Ltd/bgu-entrepreneurship", ref: "refs/heads/feat/bgu-159", sha: "source", token: "test-token", fetchImpl };
  assert.equal(await isPreviouslyDeliveredPullRequestMerge({ ...base, wasDelivered: (sha) => sha === "squash" }), true);
  assert.equal(await isPreviouslyDeliveredPullRequestMerge({ ...base, wasDelivered: () => false }), false);
});

test("suppresses a delivered merge commit on main or stage when associated PR omits its commit count", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const body = url.endsWith("/pulls")
      ? [{ number: 191, merged_at: "2026-12-23T06:53:52Z", merge_commit_sha: "merge", commits: null }]
      : url.endsWith("/pulls/191")
        ? { commits: 1 }
        : [{ sha: "source" }];
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const base = { repository: "Luden-Labs-Ltd/harbor-quest", sha: "merge", token: "test-token", fetchImpl, wasDelivered: (sha) => sha === "source" };
  assert.equal(await isPreviouslyDeliveredPullRequestMerge({ ...base, ref: "refs/heads/main" }), true);
  assert.equal(await isPreviouslyDeliveredPullRequestMerge({ ...base, ref: "refs/heads/stage" }), true);
  assert.equal(calls.length, 6);
  assert.equal(await isPreviouslyDeliveredPullRequestMerge({ ...base, wasDelivered: () => false, ref: "refs/heads/stage" }), false);
});

test("recognizes an already delivered merge from matching commit trees when PR metadata is unavailable", async () => {
  const fetchImpl = async (url) => url.endsWith("/commits/source")
    ? new Response(JSON.stringify({ commit: { tree: { sha: "same-tree" } } }), { status: 200 })
    : new Response("forbidden", { status: 403 });
  const base = {
    repository: "Luden-Labs-Ltd/BookOfLifeV2", ref: "refs/heads/stage", sha: "merge", token: "test-token",
    mergeTreeSha: "same-tree", parentShas: ["base", "source"], wasDelivered: (sha) => sha === "source", fetchImpl,
  };
  assert.equal(await isPreviouslyDeliveredPullRequestMerge(base), true);
  assert.equal(await isPreviouslyDeliveredPullRequestMerge({ ...base, mergeTreeSha: "changed-tree" }), false);
  assert.equal(await isPreviouslyDeliveredPullRequestMerge({ ...base, wasDelivered: () => false }), false);
});

test("suppresses a merge when every source-side commit was delivered and PR metadata is unavailable", async () => {
  const fetchImpl = async (url) => url.includes("/compare/base...source")
    ? new Response(JSON.stringify({ total_commits: 2, commits: [{ sha: "source-one" }, { sha: "source" }] }), { status: 200 })
    : new Response("forbidden", { status: 403 });
  const base = {
    repository: "Luden-Labs-Ltd/bgu-entrepreneurship", ref: "refs/heads/main", sha: "merge", token: "test-token",
    parentShas: ["base", "source"], wasDelivered: (sha) => ["source-one", "source"].includes(sha), fetchImpl,
  };
  assert.equal(await isPreviouslyDeliveredPullRequestMerge(base), true);
  assert.equal(await isPreviouslyDeliveredPullRequestMerge({ ...base, wasDelivered: (sha) => sha === "source" }), false);
});
