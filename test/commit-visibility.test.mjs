import assert from "node:assert/strict";
import test from "node:test";
import { privateManagerCommit } from "../dist/commit-visibility.js";
import { deliverGitHubCommitMessages } from "../dist/github-duplicates.js";

const repo = "Luden-Labs-Ltd/joke_bote";
const normal = { filename: "src/admin.ts", patch: "@@ -2 +2 @@\n-old()\n+showMeetings()\n payrollView()", additions: 1, deletions: 1 };

test("sensitive paths, renames, changed lines, titles and summaries suppress the entire mixed commit", () => {
  for (const file of [
    { ...normal, filename: "src/payroll-view.ts" },
    { ...normal, filename: "src/invoice-plane.ts" },
    { ...normal, previous_filename: "src/invoices.ts" },
    { ...normal, patch: "-renderPayroll()\n+render()" },
    { ...normal, patch: "-render()\n+showInvoices()" },
  ]) {
    assert.equal(privateManagerCommit(repo.toUpperCase(), [normal, file]), true);
    assert.equal(privateManagerCommit("Luden-Labs-Ltd/other", [normal, file]), false);
  }
  for (const text of ["Salary adjustment", "Оклады", "Зарплаты", "Инвойсы", "счёт на оплату"]) {
    assert.equal(privateManagerCommit(repo, [normal], "", text), true);
  }
  assert.equal(privateManagerCommit(repo, [normal], "Fix meeting reminders"), false);
});

test("incomplete data is withheld for Manager Bot only", () => {
  for (const files of [undefined, [], [{ filename: "src/admin.ts" }], [{ ...normal, additions: 2 }], Array(300).fill(normal)]) {
    assert.equal(privateManagerCommit(repo, files), true);
    assert.equal(privateManagerCommit("another/joke_bote", files), false);
  }
});

test("a mixed push skips only the private commit for LTD and records only true deliveries", async () => {
  const sent = [], recorded = [];
  const failures = await deliverGitHubCommitMessages({
    repository: repo, chatIds: [10, 20],
    messages: [{ sha: "private", text: "private", excludedChatId: 10 }, { sha: "normal", text: "normal" }],
    wasDelivered: () => false, wasTreeDelivered: () => false, wasPatchDelivered: () => false,
    send: async (id, text) => { sent.push([id, text]); return { message_id: 1 }; },
    markDelivered: (sha, id) => recorded.push([id, sha]),
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(sent.sort(), [[10, "normal"], [20, "normal"], [20, "private"]]);
  assert.deepEqual(recorded.sort(), sent);
});
