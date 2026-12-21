export type CommitKind = "code" | "tests_docs" | "mixed" | "unknown";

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
