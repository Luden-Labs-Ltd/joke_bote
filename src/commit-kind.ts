export type CommitKind = "code" | "tests_docs" | "mixed" | "unknown";

export type WebhookCommitFiles = { added?: string[]; modified?: string[]; removed?: string[] };

export function filesFromWebhook(commit: WebhookCommitFiles): { filename: string }[] | undefined {
  if (![commit.added, commit.modified, commit.removed].every(Array.isArray)) return undefined;
  const paths = [...commit.added!, ...commit.modified!, ...commit.removed!];
  if (!paths.every((path) => typeof path === "string" && path.length > 0)) return undefined;
  return [...new Set(paths)].map((filename) => ({ filename }));
}

export function summarizeUnverifiedDiff(files: { filename: string }[] | undefined): string {
  if (!files?.length) return "Список файлов и diff недоступны; содержание коммита не проверено.";
  const names = files.slice(0, 3).map(({ filename }) => filename.split("/").at(-1) || filename);
  const suffix = files.length > names.length ? ` и ещё ${files.length - names.length}` : "";
  return `Изменены файлы ${names.join(", ")}${suffix}; содержание изменений не проверено из-за недоступного diff.`;
}

export function classifyCommitFiles(files: { filename: string }[] | undefined, complete = true): CommitKind {
  if (!complete || !files?.length) return "unknown";
  let support = false;
  let code = false;
  for (const { filename } of files) {
    const path = filename.toLowerCase();
    const name = path.split("/").at(-1) ?? "";
    const isSupport = /(^|\/)(__tests__|__mocks__|tests?|e2e|integration|docs?|documentation|stories|fixtures|screenshots)(\/|$)/.test(path)
      || /(^|[._-])(test|spec|stories|story|fixture)([._-]|$)/.test(name)
      || /\.(md|mdx|rst|adoc|txt)$/.test(name)
      || /^(readme|changelog|license|contributing)(\.|$)/.test(name);
    if (isSupport) support = true;
    else code = true;
  }
  return support && code ? "mixed" : support ? "tests_docs" : "code";
}

export function commitKindLabel(kind: CommitKind): string {
  switch (kind) {
    case "code": return "Изменён код";
    case "tests_docs": return "Только тесты и документация";
    case "mixed": return "Код, тесты или документация";
    case "unknown": return "Состав изменений не проверен";
  }
}
