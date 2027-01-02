import { createHash } from "node:crypto";

type PatchFile = {
  filename: string; previous_filename?: string; status?: string;
  patch?: string; additions?: number; deletions?: number;
};

// Keep context and whitespace to distinguish similar edits in different code.
export function commitPatchHash(files?: PatchFile[]): string | undefined {
  if (!files?.length || files.length >= 300) return undefined;
  const patches: string[] = [];
  for (const file of files) {
    if (!file.patch || !file.status || !file.patch.startsWith("@@ ")) return undefined;
    const lines = file.patch.split("\n");
    if (lines.filter(line => line.startsWith("+")).length !== file.additions ||
        lines.filter(line => line.startsWith("-")).length !== file.deletions) return undefined;
    const patch = file.patch.replace(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/gm, "@@");
    patches.push(JSON.stringify([file.filename, file.previous_filename, file.status, patch]));
  }
  return createHash("sha256").update(JSON.stringify(patches.sort())).digest("hex");
}

// Webhooks can overlap while Telegram is responding. Serialize each destination
// within this single-instance bot so the next push sees the confirmed delivery.
const deliveries = new Map<string, Promise<void>>();
async function inDeliveryOrder(key: string, run: () => Promise<void>): Promise<void> {
  const current = (deliveries.get(key) ?? Promise.resolve()).then(run, run);
  deliveries.set(key, current);
  try {
    await current;
  } finally {
    if (deliveries.get(key) === current) deliveries.delete(key);
  }
}

export async function isPreviouslyDeliveredPullRequestMerge(input: {
  repository: string;
  ref?: string;
  sha: string;
  token?: string;
  mergeTreeSha?: string;
  parentShas?: string[];
  wasDelivered: (sha: string) => boolean;
  wasTreeDelivered?: (treeSha: string) => boolean;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  // Squash merges can have the same tree as the already announced source
  // commit. This check also works without pull-request API access.
  if (input.mergeTreeSha && input.wasTreeDelivered?.(input.mergeTreeSha)) return true;
  if (!input.ref?.startsWith("refs/heads/") || !input.token) return false;
  const [owner, repo] = input.repository.split("/", 2);
  if (!owner || !repo) return false;
  const base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${input.token}`, "User-Agent": "manager-bot", "X-GitHub-Api-Version": "2022-11-28" };
  const request = input.fetchImpl ?? fetch;
  try {
    // A regular two-parent merge may have the exact tree of its delivered
    // source parent. Commit data requires only repository read access, unlike
    // PR metadata, which can be unavailable to a fine-grained token.
    const sourceSha = input.parentShas?.length === 2 ? input.parentShas[1] : undefined;
    if (sourceSha && input.mergeTreeSha && input.wasDelivered(sourceSha)) {
      const source = await request(`${base}/commits/${encodeURIComponent(sourceSha)}`, { headers });
      if (source.ok) {
        const detail = (await source.json()) as { commit?: { tree?: { sha?: string } } };
        if (detail.commit?.tree?.sha === input.mergeTreeSha) return true;
      }
    }
    // A merge tree changes when main advanced after the source branch split.
    // Compare both parents to find the exact source-side commits without
    // relying on PR metadata access, which can be absent for a fine-grained token.
    const baseSha = input.parentShas?.length === 2 ? input.parentShas[0] : undefined;
    if (baseSha && sourceSha && input.wasDelivered(sourceSha)) {
      const comparison = await request(`${base}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(sourceSha)}`, { headers });
      if (comparison.ok) {
        const detail = (await comparison.json()) as { total_commits?: number; commits?: { sha: string }[] };
        const commits = detail.commits;
        if (commits && Number.isInteger(detail.total_commits) && detail.total_commits! > 0 && detail.total_commits! <= 250 &&
          commits.length === detail.total_commits && commits.at(-1)?.sha === sourceSha &&
          commits.every((item) => input.wasDelivered(item.sha))) return true;
      }
    }
    const associated = await request(`${base}/commits/${encodeURIComponent(input.sha)}/pulls`, { headers });
    if (!associated.ok) return false;
    const pulls = (await associated.json()) as { number: number; merged_at: string | null; merge_commit_sha: string | null; commits?: number | null }[];
    for (const pr of pulls) {
      if (!pr.merged_at || !pr.merge_commit_sha) continue;
      // The source branch can be pushed after its squash or merge commit was
      // already announced. GitHub associates the source SHA with that PR.
      if (pr.merge_commit_sha !== input.sha && input.wasDelivered(pr.merge_commit_sha)) return true;
      if (pr.merge_commit_sha !== input.sha) continue;
      let count = pr.commits;
      if (!Number.isInteger(count)) {
        const details = await request(`${base}/pulls/${pr.number}`, { headers });
        if (!details.ok) continue;
        count = ((await details.json()) as { commits?: number }).commits;
      }
      if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 100) continue;
      const response = await request(`${base}/pulls/${pr.number}/commits?per_page=100`, { headers });
      if (!response.ok) continue;
      const commits = (await response.json()) as { sha: string }[];
      if (commits.length === count && commits.every((item) => item.sha !== input.sha && input.wasDelivered(item.sha))) return true;
    }
  } catch {
    // Missing PR metadata should never hide a real commit.
  }
  return false;
}

export async function deliverGitHubCommitMessages(input: {
  repository: string;
  ref?: string;
  token?: string;
  chatIds: number[];
  messages: { sha: string; text: string; excludedChatId?: number; author?: string; patchHash?: string; mergeTreeSha?: string; parentShas?: string[] }[];
  wasDelivered: (sha: string, chatId: number) => boolean;
  wasTreeDelivered: (treeSha: string, chatId: number) => boolean;
  wasPatchDelivered: (hash: string, chatId: number) => boolean;
  markDelivered: (sha: string, chatId: number, treeSha?: string, patchHash?: string, messageId?: number, author?: string) => void;
  send: (chatId: number, text: string) => Promise<{message_id: number}>;
  fetchImpl?: typeof fetch;
}): Promise<unknown[]> {
  const failures: unknown[] = [];
  await Promise.all(input.chatIds.map((chatId) => inDeliveryOrder(JSON.stringify([input.repository, chatId]), async () => {
    // Delivery order matters: a merge in this push must see its source commits
    // marked as delivered before duplicate detection runs.
    for (const item of input.messages) {
      try {
        if (item.excludedChatId === chatId || input.wasDelivered(item.sha, chatId)) continue;
        if (item.patchHash && input.wasPatchDelivered(item.patchHash, chatId)) continue;
        const skip = await isPreviouslyDeliveredPullRequestMerge({
          repository: input.repository,
          ref: input.ref,
          sha: item.sha,
          token: input.token,
          mergeTreeSha: item.mergeTreeSha,
          parentShas: item.parentShas,
          wasDelivered: (sha) => input.wasDelivered(sha, chatId),
          wasTreeDelivered: (tree) => input.wasTreeDelivered(tree, chatId),
          fetchImpl: input.fetchImpl,
        });
        if (skip) continue;
        const sent = await input.send(chatId, item.text);
        input.markDelivered(item.sha, chatId, item.mergeTreeSha, item.patchHash, sent?.message_id, item.author);
      } catch (error) {
        failures.push(error);
      }
    }
  })));
  return failures;
}
