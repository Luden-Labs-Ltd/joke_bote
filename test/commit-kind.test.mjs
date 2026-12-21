import test from "node:test";
import assert from "node:assert/strict";
import { classifyCommitFiles, commitKindLabel, filesFromWebhook, summarizeUnverifiedDiff } from "../dist/commit-kind.js";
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

test("names the actual changed file types", () => {
  const examples = [
    [["apps/mobile/src/training/training-screen.tsx", "docs/TRAINING_MODE.md"], "Код и документация"],
    [["src/main.ts", "src/main.test.ts"], "Код и тесты"],
    [["src/main.ts", "src/main.test.ts", "README.md"], "Код, тесты и документация"],
    [["src/main.test.ts"], "Только тесты"],
    [["README.md"], "Только документация"],
    [["src/main.test.ts", "README.md"], "Только тесты и документация"],
  ];
  for (const [paths, expected] of examples) {
    const files = paths.map((filename) => ({ filename }));
    assert.equal(commitKindLabel(classifyCommitFiles(files), files), expected);
  }
});

test("uses a complete webhook file list when the private GitHub diff is unavailable", () => {
  const files = filesFromWebhook({ added: [], modified: ["backend/src/auth/sign-in-email.ts", "backend/src/auth/email-otp.service.spec.ts"], removed: ["docs/status.md"] });
  assert.equal(classifyCommitFiles(files, Boolean(files)), "mixed");
  assert.match(summarizeUnverifiedDiff(files), /sign-in-email\.ts/);
  assert.match(summarizeUnverifiedDiff(files), /содержание изменений не проверено/);
  assert.equal(filesFromWebhook({ modified: ["src/main.ts"] }), undefined);
  assert.equal(classifyCommitFiles(filesFromWebhook({ modified: ["src/main.ts"] })), "unknown");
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
