type FileChange = {
  filename: string;
  previous_filename?: string;
  patch?: string;
  additions?: number;
  deletions?: number;
};

// An announcement links to the entire commit, so one private change hides the whole link.
const privateTopic = /payroll|salar(?:y|ies)|invoic|payslip|зарплат|заработн\p{L}*\s+плат|оклад|инвойс|сч[её]т\p{L}*\s+на\s+оплат/iu;

export function privateManagerCommit(repository: string, files: FileChange[] | undefined, ...texts: string[]): boolean {
  if (repository.toLowerCase() !== "luden-labs-ltd/joke_bote") return false;
  if (texts.some(text => privateTopic.test(text))) return true;
  if (!files?.length || files.length >= 300) return true;
  return files.some(file => {
    if (privateTopic.test(file.filename) || privateTopic.test(file.previous_filename ?? "")) return true;
    // Without a complete diff, a shared module could contain a private change.
    if (!file.patch) return true;
    let added = 0, removed = 0;
    for (const line of file.patch.split("\n")) {
      if (line.startsWith("+")) added++;
      else if (line.startsWith("-")) removed++;
      else continue;
      if (privateTopic.test(line)) return true;
    }
    return (file.additions !== undefined && added !== file.additions)
      || (file.deletions !== undefined && removed !== file.deletions);
  });
}
