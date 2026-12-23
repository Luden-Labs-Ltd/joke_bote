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
