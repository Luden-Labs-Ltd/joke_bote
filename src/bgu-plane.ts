import { planeList } from "./plane-list.js";
import { projectSeeds } from "./project-seeds.js";
import type { Task, Member } from "./bgu-view.js";

const project = projectSeeds.find(([name]) => name === "BGU Entrepreneurship")![1];
const base = "https://tracker.luden-labs.com/api/v1/workspaces/project/projects/" + project + "/";
type Issue = {
  id: string; sequence_id: number; name: string; target_date: string | null;
  state: string; assignees: string[]; archived_at?: string; deleted_at?: string; is_draft?: boolean;
};

export async function readBgu(key: string, request = fetch) {
  if (!key) throw new Error("Missing BGU key");
  const get = (path: string) => request(base + path, {
    headers: { "X-API-Key": key }, redirect: "error", signal: AbortSignal.timeout(15000),
  });
  const [users, states, issues] = await Promise.all([
    planeList<{id: string; display_name: string}>("members/", get),
    planeList<{id: string; name: string; group: string}>("states/", get),
    planeList<Issue>("work-items/", get),
  ]);
  const members: Member[] = users.map(u => ({ id: u.id, name: u.display_name }));
  const statuses = new Map(states.map(s => [s.id, s]));
  const tasks: Task[] = [];
  for (const item of issues) {
    if (!item.target_date || item.archived_at || item.deleted_at || item.is_draft) continue;
    const state = statuses.get(item.state);
    if (!state?.group || !state.name || !Array.isArray(item.assignees) || !item.id ||
        !/^\d{4}-\d{2}-\d{2}$/.test(item.target_date)) throw new Error("Incomplete BGU item");
    tasks.push({ id: item.id, number: item.sequence_id, name: item.name, due: item.target_date,
      group: state.group, state: state.name, assignees: item.assignees });
  }
  return { members, tasks };
}
