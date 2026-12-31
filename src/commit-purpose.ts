import { fileKind, isQaRuntimeFile, type CommitKind } from "./commit-kind.js";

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

export function shouldNotifyCommitPurpose(purpose: CommitPurpose): boolean {
  return purpose === "feature" || purpose === "fix" || purpose === "refactor"
    || purpose === "performance" || purpose === "maintenance";
}

export function supportOnlyPurpose(files: { filename: string }[] | undefined, kind: CommitKind): CommitPurpose | undefined {
  if (kind !== "tests_docs" || !files?.length) return undefined;
  const tests = files.filter((file) => fileKind(file.filename) === "tests");
  if (tests.length === files.length) return "tests";
  if (tests.length === 0) return "docs";
  return "tests_docs";
}

type CommitFiles = { filename: string; patch?: string }[] | undefined;

export function hasIsolatedPractice(files: CommitFiles): boolean {
  return Boolean(files?.some((file) => file.filename === "docs/features/synthetic-suggestions.md"
    && /^\+(?!\+\+).*isolated QA build/im.test(file.patch ?? ""))
    && files.some((file) => fileKind(file.filename) === "code" && file.filename.includes("suggestion-practice") && file.patch));
}

function hasGroundedEnvironment(summary: string, files: CommitFiles): boolean {
  const mentionsQa = /\bqa\b(?![-‑ ](?:проверк|тест|сценари|скрипт))|(?:тестов|изолированн)[а-яё]*\s+(?:стенд|окружени|сборк|сред[аеуы])|(?:geo|гео)[\s-]?(?:stand|стенд)/i.test(summary);
  if (!mentionsQa) return true;
  return hasIsolatedPractice(files) || Boolean(files?.some((file) => isQaRuntimeFile(file)
    || (fileKind(file.filename) === "code" && file.patch
      && /(?:^|\/)(?:\.env\.qa|(?:docker-)?compose\.qa\.ya?ml|qa\.env)$/i.test(file.filename))));
}

export function isGroundedSupportSummary(summary: string, purpose: CommitPurpose, files?: CommitFiles): boolean {
  const supportScope = purpose === "tests"
    ? /^(?:В тестах|Тесты|Проверки|Тестовые)/i
    : purpose === "docs"
      ? /^(?:В документации|Документация|Документированы)/i
      : /^(?:В тестах и документации|Тесты и документация|QA-проверки и документация)/i;
  return supportScope.test(summary) && hasGroundedEnvironment(summary, files)
    && !/(?:добавлен[аоы]?|реализован[аоы]?|внедрен[аоы]?)\s+(?:нов[а-яё]*\s+)?(?:возможност|функци|функциональност)/i.test(summary);
}

export function parseCommitPurpose(value: unknown): CommitPurpose | undefined {
  return value === "feature" || value === "fix" || value === "refactor" || value === "performance" || value === "maintenance" || value === "unknown"
    ? value : undefined;
}

export function normalizeInfrastructurePurpose<T extends { purpose: CommitPurpose; summary: string }>(analysis: T): T {
  if (analysis.purpose !== "feature") return analysis;
  const summary = analysis.summary.toLowerCase();
  const requestLimit = /огранич[а-яё]*\s+(?:частот[а-яё]*|количеств[а-яё]*|частых|чрезмерных)\s+[^.!?]{0,55}запрос/i.test(summary)
    || /запрос[а-яё]*\s+[^.!?]{0,35}огранич[а-яё]*\s+(?:по\s+ip|частот)/i.test(summary);
  const docsRestriction = /(?:огранич[а-яё]*|отключ[а-яё]*|закры[а-яё]*|сокры[а-яё]*)\s+[^.!?]{0,65}(?:документац|swagger|openapi|redoc)/i.test(summary);
  const priorityAdjustment = /^(?:изменен[аоы]?|поменян[аоы]?|настроен[аоы]?|повышен[аоы]?)\s+[^.!?]{0,140}/i.test(summary);
  const pushPriority = priorityAdjustment && /(?:push|пуш)[^.!?]{0,90}приоритет|приоритет[^.!?]{0,90}(?:push|пуш)/i.test(summary);
  return requestLimit || docsRestriction || pushPriority ? { ...analysis, purpose: "maintenance" } : analysis;
}

export function normalizeQaPurpose<T extends { purpose: CommitPurpose; summary: string }>(analysis: T, files: { filename: string; patch?: string }[] | undefined): T {
  if (analysis.purpose !== "feature" || !/синтетическ[а-яё]*\s+предложен|предложен[а-яё]*\s+синтетическ/i.test(analysis.summary)) return analysis;
  if (!hasIsolatedPractice(files)) return analysis;
  const summary = /\bQA\b|стенд/i.test(analysis.summary)
    ? analysis.summary
    : `В изолированном QA-стенде ${analysis.summary.replace(/^./, (letter) => letter.toLocaleLowerCase("ru"))}`;
  return { ...analysis, purpose: "maintenance", summary };
}

export function normalizeFixPurpose<T extends { purpose: CommitPurpose; summary: string }>(analysis: T, commitMessage: string, files: { filename: string; patch?: string }[] | undefined): T {
  if (analysis.purpose !== "feature" && analysis.purpose !== "refactor") return analysis;
  const existingCodeChanged = files?.some((file) => fileKind(file.filename) === "code"
    && /^-(?!--)[^\n]*\S/m.test(file.patch ?? "")
    && /^\+(?!\+\+)[^\n]*\S/m.test(file.patch ?? ""));
  const malformedResponseGuard = /валидац[^.!?]{0,100}(?:каталог|ответ|некорректн|дубликат|JSON)/i.test(analysis.summary)
    && files?.some((file) => fileKind(file.filename) === "code"
      && /(?:parse|validat|invalid|error)/i.test(file.patch ?? "")
      && /(?:throw|retry|refetch)/i.test(file.patch ?? ""));
  if (analysis.purpose === "feature" && existingCodeChanged && malformedResponseGuard) {
    return { ...analysis, purpose: "fix" };
  }
  if (!/^fix(?:\([^\n)]*\))?!?:/i.test(commitMessage.trim())) return analysis;
  if (/без\s+изменен[а-яё]*\s+поведен/i.test(analysis.summary)) return analysis;
  if (/нов[а-яё]*\s+(?:возможност|экран|страниц|эндпоинт)/i.test(analysis.summary)) return analysis;
  return existingCodeChanged ? { ...analysis, purpose: "fix" } : analysis;
}

export function normalizeCommitDeliveryPurpose<T extends { purpose: CommitPurpose; summary: string }>(analysis: T, files: { filename: string; patch?: string }[] | undefined): T {
  if (analysis.purpose !== "refactor") return analysis;
  const deliveryPatch = files?.find((file) => file.filename === "src/github-duplicates.ts")?.patch ?? "";
  if (!/\+\s*for \(const item of input\.messages\)/.test(deliveryPatch)
    || !/\+\s*input\.markDelivered\(item\.sha, chatId/.test(deliveryPatch)) return analysis;
  return {
    ...analysis,
    purpose: "fix",
    summary: "Исправлено дублирование уведомлений: коммиты одного пуша теперь отправляются по порядку, до проверки merge-коммита.",
  };
}

export function isGroundedCommitAnalysis(analysis: { purpose: CommitPurpose; summary: string }, files: { filename: string; patch?: string }[] | undefined): boolean {
  if (!hasGroundedEnvironment(analysis.summary, files)) return false;
  // A guard that rejects incorrect commit analysis fixes an existing reporting
  // defect; adding a helper function does not make it a product feature.
  if (analysis.purpose === "feature" && /проверк[а-яё]*[^.!?]{0,100}анализ[а-яё]*\s+коммит/i.test(analysis.summary)) {
    return false;
  }
  // Validation and protection of private data change runtime behavior, even when
  // the implementation also reorganizes code.
  if (analysis.purpose === "refactor" && /валидац|провер[кя]|чувствительн|персональн|утечк|безопасност|аутентификац|подпис[ьа]/i.test(analysis.summary)) {
    return false;
  }
  if (analysis.purpose === "refactor" && /(?:базов[а-яё]*\s+уровн[а-яё]*\s+трафик|(?:уч[её]т|исчислен|расч[её]т)[^.!?]{0,80}(?:трафик|кеширован|кэширован))/i.test(analysis.summary)) {
    return false;
  }

  // Log redaction or database logging settings do not delete existing rows.
  if (/удал[а-яё]*\s+[^.!?]{0,70}данн[а-яё]*\s+из\s+(?:логов\s+и\s+)?баз[ыое]\s+данн/i.test(analysis.summary)) {
    const productionPatches = files?.filter((file) => fileKind(file.filename) === "code").map((file) => file.patch ?? "").join("\n") ?? "";
    if (!/^\+[^+].*(?:DELETE\s+FROM|TRUNCATE\s+TABLE|\.delete\s*\()/im.test(productionPatches)) return false;
  }
  return true;
}
