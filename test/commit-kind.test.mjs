import test from "node:test";
import assert from "node:assert/strict";
import { classifyCommitFiles } from "../dist/commit-kind.js";
import { generateAuthorInsight } from "../dist/author-insight.js";

test("classifies test and documentation only commits without relying on the message", () => {
  assert.equal(classifyCommitFiles([{ filename: "src/reviews/__tests__/sync.spec.ts" }, { filename: "docs/review.md" }]), "tests_docs");
  assert.equal(classifyCommitFiles([{ filename: "src/reviews/sync.ts" }, { filename: "src/reviews/sync.test.ts" }]), "mixed");
  assert.equal(classifyCommitFiles([
    { filename: "apps/backend/src/student-work/services/peer-review.service.ts" },
    { filename: "apps/backend/test/staff-courses.e2e-spec.ts" },
    { filename: "apps/frontend/src/pages/student-portfolio/synthetic-inbox.tsx" },
  ]), "mixed");
  assert.equal(classifyCommitFiles([{ filename: "src/reviews/sync.ts" }]), "code");
  assert.equal(classifyCommitFiles([{ filename: "src/reviews/sync.test.ts" }], false), "unknown");
  assert.equal(classifyCommitFiles([]), "unknown");
});

test("author insight does not turn test-only changes into completed tasks", async () => {
  const activity = {
    activeDays: 1, repositoryCount: 1, days: [], repositories: [],
    recent: [{ sha: "a".repeat(40), summary: "Изменены только тесты или документация. Изменений кода приложения в этом коммите нет." }],
  };
  const result = await generateAuthorInsight("Alice", activity, "unused", "unused");
  assert.match(result.summary, /нельзя подтвердить выполнение продуктовых задач/);
  assert.deepEqual(result.evidence, []);
});
