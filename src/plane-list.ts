export async function planeList<T>(path: string, get: (url: string) => Promise<Response>): Promise<T[]> {
  const rows: T[] = [];
  let cursor = "";
  for (let page = 0; page < 50; page++) {
    const response = await get(path + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""));
    if (!response.ok) throw new Error("Plane unavailable");
    const data = await response.json();
    if (Array.isArray(data)) return rows.concat(data);
    if (!Array.isArray(data.results)) throw new Error("Invalid Plane result");
    rows.push(...data.results);
    if (!data.next_page_results) return rows;
    if (!data.next_cursor || cursor === data.next_cursor) break;
    cursor = data.next_cursor;
  }
  throw new Error("Incomplete Plane results");
}
