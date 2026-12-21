import { fileKind, type CommitKind } from "./commit-kind.js";

export type CommitPurpose = "feature" | "fix" | "refactor" | "performance" | "maintenance" | "tests" | "docs" | "tests_docs" | "unknown";

const labels: Record<CommitPurpose, string> = {
  feature: "Новая возможность",
  fix: "Исправление ошибки",
  refactor: "Рефакторинг",
  performance: "Оптимизация",
  maintenance: "Техническое изменение",
  tests: "Только тесты",
  docs: "Только документация",
  tests_docs: "Только тесты и документация",
  unknown: "Не удалось определить",
};

export function commitPurposeLabel(purpose: CommitPurpose): string {
  return labels[purpose];
}

export function supportOnlyPurpose(files: { filename: string }[] | undefined, kind: CommitKind): CommitPurpose | undefined {
  if (kind !== "tests_docs" || !files?.length) return undefined;
  const tests = files.filter((file) => fileKind(file.filename) === "tests");
  if (tests.length === files.length) return "tests";
  if (tests.length === 0) return "docs";
  return "tests_docs";
}

export function parseCommitPurpose(value: unknown): CommitPurpose | undefined {
  return value === "feature" || value === "fix" || value === "refactor" || value === "performance" || value === "maintenance" || value === "unknown"
    ? value : undefined;
}
