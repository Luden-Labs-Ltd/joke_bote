export type CommitKind = "code" | "tests_docs" | "mixed" | "unknown";

export type WebhookCommitFiles = { added?: string[]; modified?: string[]; removed?: string[] };
export type FileKind = "code" | "tests" | "docs";

export function isEmptyCommitDiff(details: { stats?: { additions: number; deletions: number; total: number }; files?: { filename: string }[] }): boolean {
  return details.stats?.total === 0
    && details.stats.additions === 0
    && details.stats.deletions === 0
    && Array.isArray(details.files)
    && details.files.length === 0;
}

export function fileKind(filename: string): FileKind {
  const path = filename.toLowerCase();
  const name = path.split("/").at(-1) ?? "";
  if (/(^|\/)(__tests__|__mocks__|tests?|e2e|integration|stories|fixtures|screenshots|qa|\.maestro|\.husky)(\/|$)/.test(path)
    || /^(?:scripts\/(?:local-regression|hooks)|\.github\/(?:scripts|workflows))\//.test(path)
    || /^scripts\/(?:verify|pre-push|check-task-overlap)\.(?:[cm]?js|tsx?)$/.test(path)
    || /^playwright(?:\.[^/]+)?\.config\.[cm]?[jt]s$/.test(name)
    || /(^|[._-])(test|spec|stories|story|fixture)([._-]|$)/.test(name)) return "tests";
  if (/(^|\/)(docs?|documentation)(\/|$)/.test(path)
    || /\.(md|mdx|rst|adoc|txt)$/.test(name)
    || /^(readme|changelog|license|contributing|agents|claude)(\.|$)/.test(name)) return "docs";
  return "code";
}

export function hasUnavailableCodeDiff(files: { filename: string; patch?: string }[] | undefined): boolean {
  return !files?.some((file) => fileKind(file.filename) === "code" && file.patch)
    || files.some((file) => fileKind(file.filename) === "code"
      && !file.patch
      && !/\.(?:avif|gif|jpe?g|png|webp|ico|mp3|m4a|ogg|wav|mp4|webm|woff2?|ttf|otf)$/i.test(file.filename));
}

export function isCommentOnlyCommit(files: { filename: string; patch?: string; status?: string }[] | undefined): boolean {
  const codeFiles = files?.filter((file) => fileKind(file.filename) === "code") ?? [];
  if (!codeFiles.length || codeFiles.some((file) => !/\.[cm]?[jt]sx?$/i.test(file.filename)
    || (file.status && file.status !== "modified") || !file.patch)) return false;
  const changed = codeFiles.flatMap((file) => file.patch!.split("\n")
    .filter((line) => /^[+-](?![+-])/.test(line))
    .map((line) => line.slice(1).trim())
    .filter(Boolean));
  return changed.length > 0 && changed.every((line) => /^(?:\/\/|\/\*|\*|\*\/)/.test(line));
}

export function formatCodeDiff(files: { filename: string; patch?: string }[] | undefined): string {
  const codeFiles = (files ?? []).filter((file) => fileKind(file.filename) === "code" && file.patch);
  const full = codeFiles.map((file) => `Файл: ${file.filename}\n${file.patch}`).join("\n\n");
  if (full.length < 80_000) return full;
  const compact = codeFiles.map((file) => `Файл: ${file.filename}\n${file.patch!.split("\n").filter((line) => !line.startsWith(" ")).join("\n")}`).join("\n\n");
  return compact.length < 80_000 ? compact : compact.slice(0, 80_000);
}

export function formatSupportDiff(files: { filename: string; patch?: string }[] | undefined): string {
  const supportFiles = (files ?? []).filter((file) => fileKind(file.filename) !== "code" && file.patch);
  const compact = supportFiles.map((file) => `Файл: ${file.filename}\n${file.patch!.split("\n").filter((line) => !line.startsWith(" ")).join("\n")}`).join("\n\n");
  return compact.length <= 60_000 ? compact : "";
}

export function hasUnavailableSupportDiff(files: { filename: string; patch?: string }[] | undefined): boolean {
  return !files?.length || files.some((file) => fileKind(file.filename) !== "code"
    && !file.patch
    && !/\.(?:avif|gif|jpe?g|png|webp|ico|mp3|m4a|ogg|wav|mp4|webm|woff2?|ttf|otf)$/i.test(file.filename));
}

export function isQaRuntimeFile(file: { filename: string; patch?: string }): boolean {
  const path = file.filename.toLowerCase();
  return /(^|\/)qa\/.*\.[cm]?[jt]sx?$/.test(path)
    && !/(^|\/)(scripts|tests?|e2e|__tests__|__mocks__)\//.test(path)
    && !/(^|[._-])(test|spec)([._-]|$)/.test(path.split("/").at(-1) ?? "")
    && Boolean(file.patch);
}

export function formatQaRuntimeDiff(files: { filename: string; patch?: string }[] | undefined): string {
  const full = (files ?? [])
    .filter(isQaRuntimeFile)
    .map((file) => `Файл: ${file.filename}\n${file.patch!.split("\n").filter((line) => !line.startsWith(" ")).join("\n")}`)
    .join("\n\n");
  return full.length <= 8_000 ? full : `${full.slice(0, 7_950)}\n[Остальной diff QA-стенда не передан]`;
}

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
  const kinds = new Set(files.map(({ filename }) => fileKind(filename)));
  const support = kinds.has("tests") || kinds.has("docs");
  const code = kinds.has("code");
  return support && code ? "mixed" : support ? "tests_docs" : "code";
}

export function commitKindLabel(kind: CommitKind, files?: { filename: string }[]): string {
  if (kind !== "unknown" && files?.length) {
    const kinds = new Set(files.map(({ filename }) => fileKind(filename)));
    const parts = (["code", "tests", "docs"] as const).filter((part) => kinds.has(part)).map((part) => ({ code: "Код", tests: "тесты", docs: "документация" })[part]);
    if (parts.length === 1) return kinds.has("code") ? "Изменён код" : `Только ${parts[0]}`;
    return kinds.has("code") ? parts.join(", ").replace(/, ([^,]+)$/, " и $1") : `Только ${parts.join(" и ")}`;
  }
  switch (kind) {
    case "code": return "Изменён код";
    case "tests_docs": return "Только тесты или документация";
    case "mixed": return "Код и вспомогательные файлы";
    case "unknown": return "Состав изменений не проверен";
  }
}
