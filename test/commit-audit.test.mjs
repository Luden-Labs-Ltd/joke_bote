import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommitStore } from "../dist/commit-store.js";
import { runCommitAudit } from "../dist/commit-audit.js";

const repo = "example/app";
const code = [{ filename: "src/a.ts", patch: "@@ -1 +1 @@\n-old()\n+save()" }];
const correction = { issue: "scope", purpose: "fix", summary: "Исправлено сохранение ответа.", evidence: "+save()" };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "commit-audit-"));
  const path = join(dir, "store.sqlite");
  const stores = [];
  const open = () => {
    const store = new CommitStore(path);
    stores.push(store);
    return store;
  };
  t.after(() => {
    for (const store of stores) store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store: open(), open };
}

function deliver(store, sha = "a".repeat(40), summary = "Добавлено сохранение ответа.") {
  store.upsertCommit({
    repository: repo,
    sha,
    message: "fix: save response",
    committedAt: "2026-12-01T10:00:00Z",
    authorName: "Alice",
    url: "https://example.com/commit/" + sha,
    summary,
    purpose: "feature",
  });
  store.markCommitDelivered(repo, sha, 123, undefined, undefined, "refs/heads/main", 456, "Alice");
}

test("confirms a grounded correction, edits once and stays quiet after restart", async (t) => {
  const { store, open } = fixture(t);
  deliver(store);
  const edits = [];
  let reviews = 0;
  const now = Date.now();
  const options = {
    load: async () => code,
    review: async () => (++reviews === 1 ? correction : { issue: "ok" }),
    edit: async (...args) => {
      edits.push(args);
    },
    now,
  };
  await runCommitAudit(store.audit, options);
  assert.equal(reviews, 2);
  assert.equal(edits.length, 1);
  assert.equal(edits[0][1].chat_id, 123);
  assert.equal(edits[0][1].message_id, 456);
  assert.equal(edits[0][2].summary, correction.summary);
  const restarted = open();
  await runCommitAudit(restarted.audit, { ...options, now: now + 3 * 60 * 60 * 1000 + 1 });
  assert.equal(reviews, 2);
  assert.equal(edits.length, 1);
});

test("rejects invented QA claims and evidence absent from the patch", async (t) => {
  for (const verdict of [
    { ...correction, summary: "Исправлено сохранение ответа на QA-стенде." },
    { ...correction, evidence: "+inventedFunction()" },
  ]) {
    const { store } = fixture(t);
    deliver(store);
    let edits = 0;
    await runCommitAudit(store.audit, {
      load: async () => code,
      review: async () => verdict,
      edit: async () => {
        edits++;
      },
      now: Date.now(),
    });
    assert.equal(edits, 0);
  }
});

test("persists scope advice for the next commit in the same repository", async (t) => {
  const { store, open } = fixture(t);
  deliver(store);
  let reviews = 0;
  await runCommitAudit(store.audit, {
    load: async () => code,
    review: async () => (++reviews === 1 ? correction : { issue: "ok" }),
    edit: async () => {},
    now: Date.now(),
  });
  const restarted = open();
  const advice = restarted.audit.advice(repo);
  assert.equal(typeof advice, "string");
  assert.ok(advice.length > 0);
  deliver(restarted, "b".repeat(40));
  const received = [];
  await runCommitAudit(restarted.audit, {
    load: async () => code,
    review: async (_item, _diff, value) => {
      received.push(value);
      return { issue: "ok" };
    },
    edit: async () => assert.fail("unexpected edit"),
    now: Date.now() + 3 * 60 * 60 * 1000 + 1,
  });
  assert.ok(received.includes(advice));
});

test("docs alone cannot produce a product correction", async (t) => {
  const { store } = fixture(t);
  deliver(store);
  let edits = 0;
  await runCommitAudit(store.audit, {
    load: async () => [{ filename: "docs/guide.md", patch: "@@ -1 +1 @@\n-old\n+save()" }],
    review: async () => correction,
    edit: async () => {
      edits++;
    },
    now: Date.now(),
  });
  assert.equal(edits, 0);
});

test("concurrent audits do not edit the same delivery twice", async (t) => {
  const { store, open } = fixture(t);
  deliver(store);
  const second = open();
  let edits = 0;
  const options = {
    load: async () => code,
    edit: async () => {
      edits++;
    },
    now: Date.now(),
  };
  let reviews = 0;
  options.review = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return ++reviews === 1 ? correction : { issue: "ok" };
  };
  await Promise.all([runCommitAudit(store.audit, options), runCommitAudit(second.audit, options)]);
  assert.equal(edits, 1);
});

test("a second disagreement ends the review without editing or learning", async (t) => {
  const { store } = fixture(t);
  deliver(store);
  let calls = 0;
  const now = Date.now();
  const options = {
    load: async () => code,
    review: async () => {
      calls++;
      return correction;
    },
    edit: async () => assert.fail(),
  };
  const result = await runCommitAudit(store.audit, { ...options, now });
  assert.equal(result.rejected, 1);
  assert.equal(store.audit.advice(repo), "");
  await runCommitAudit(store.audit, { ...options, now: now + 10800001 });
  assert.equal(calls, 2);
});

test("cannot send a replacement or re-edit after Telegram failure, even with multiple chats", async (t) => {
  const { store, open } = fixture(t);
  deliver(store);
  store.markCommitDelivered(repo, "a".repeat(40), 456, undefined, undefined, "refs/heads/main", 789, "Alice");
  store.markCommitDelivered(repo, "a".repeat(40), 101); // historical delivery with no message ID
  const now = Date.now();
  const ids = [];
  let calls = 0;
  const options = {
    load: async () => code,
    review: async () => (++calls === 1 ? correction : { issue: "ok" }),
    edit: async (_, d) => {
      ids.push(d.message_id);
      if (d.message_id === 456) throw Error("not editable");
    },
  };
  const result = await runCommitAudit(store.audit, { ...options, now });
  assert.equal(result.failed, 1);
  assert.equal(result.edited, 1);
  await runCommitAudit(open().audit, { ...options, now: now + 10800001 });
  assert.deepEqual(ids.sort(), [456, 789]);
  assert.equal(calls, 2);
});

test("a second scheduled tick waits three hours and skips oversized changes before calling Gemini", async (t) => {
  const { store } = fixture(t);
  const now = Date.now();
  let calls = 0;
  const options = {
    load: async () => [{ filename: "src/a.ts", patch: "+" + "x".repeat(25000) }],
    review: async () => {
      calls++;
      return correction;
    },
    edit: async () => assert.fail(),
  };
  await runCommitAudit(store.audit, { ...options, now });
  deliver(store);
  assert.equal(await runCommitAudit(store.audit, { ...options, now: now + 10799999 }), undefined);
  assert.equal((await runCommitAudit(store.audit, { ...options, now: now + 10800000 })).skipped, 1);
  assert.equal(calls, 0);
});

test("audit does not edit a private Manager Bot commit in LTD", async t => {
  const { store } = fixture(t);
  const repository = "Luden-Labs-Ltd/joke_bote", sha = "a".repeat(40);
  store.upsertCommit({ repository, sha, message: "change", committedAt: new Date().toISOString(),
    authorName: "Alice", url: "https://example.org/", summary: "Добавлено сохранение ответа.", purpose: "feature" });
  for (const chat of [123, 456]) store.markCommitDelivered(repository, sha, chat, undefined, undefined, "refs/heads/main", 1, "Alice");
  const edits = [];
  let reviews = 0;
  await runCommitAudit(store.audit, {
    ltdCommitChatId: 123,
    load: async () => [{ ...code[0], filename: "src/payroll.ts" }],
    review: async () => ++reviews === 1 ? correction : { issue: "ok" },
    edit: async (_, delivery) => edits.push(delivery.chat_id),
  });
  assert.deepEqual(edits, [456]);
});
