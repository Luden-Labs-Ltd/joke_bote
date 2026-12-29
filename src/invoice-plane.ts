import { createHash } from "node:crypto";
import { zipSync } from "fflate";
import { projectSeeds } from "./project-seeds.js";

const origin = "https://tracker.luden-labs.com";
const project = projectSeeds.find(([name]) => name === "invoice")![1];
const base = origin + "/api/v1/workspaces/project/projects/" + project + "/";
export const board = origin + "/project/projects/" + project + "/issues/";
export type Attachment = { id: string; issue: number; issueId: string; login: string; name: string };
type Issue = { id: string; sequence_id: number; name: string; created_at: string };
type Asset = { id: string; created_by: string; attributes: { name: string }; is_uploaded: boolean; is_deleted: boolean; is_archived: boolean };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function billingMonth(issue: Pick<Issue, "name" | "created_at">) {
  const match = issue.name.match(/\b(0?[1-9]|1[012])[.\/-](20\d\d)\b/);
  if (match) return match[2] + "-" + match[1].padStart(2, "0");
  const iso = issue.name.match(/\b(20\d\d)-(0[1-9]|1[012])\b/);
  return iso?.[0] ?? new Date(Date.parse(issue.created_at) + 10800000).toISOString().slice(0, 7);
}

export class PlaneInvoices {
  constructor(private key: string, private request = fetch) {}

  private api(path: string, method = "GET", data?: object) {
    if (!this.key) throw new Error("Missing Plane key");
    return this.request(base + path, {
      method, headers: { "X-API-Key": this.key, ...(data ? {"Content-Type":"application/json"} : {}) },
      body: data ? JSON.stringify(data) : undefined, redirect: "manual", signal: AbortSignal.timeout(15000),
    });
  }

  private async list<T>(path: string): Promise<T[]> {
    const rows: T[] = [];
    let cursor = "";
    for (let page = 0; page < 50; page++) {
      const response = await this.api(path + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""));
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

  async members() {
    const users = await this.list<{id: string; display_name: string}>("members/");
    return new Map(users.map(user => [user.id, user.display_name]));
  }

  async files(month: string) {
    const [users, issues] = await Promise.all([this.members(), this.list<Issue>("work-items/")]);
    const files: Attachment[] = [];
    for (const issue of issues.filter(row => billingMonth(row) === month)) {
      if (!uuid.test(issue.id)) throw new Error("Invalid issue");
      const assets = await this.list<Asset>("work-items/" + issue.id + "/attachments/");
      for (const a of assets) {
        if (!a.is_uploaded || a.is_archived || a.is_deleted || !/\.pdf$/i.test(a.attributes.name)) continue;
        if (!uuid.test(a.id)) throw new Error("Invalid asset");
        files.push({ id: a.id, issue: issue.sequence_id, issueId: issue.id, login: users.get(a.created_by) ?? "?", name: a.attributes.name });
      }
    }
    return files;
  }

  private async monthlyIssue(month: string) {
    const name = "Invoice " + month.slice(5) + "." + month.slice(0,4);
    const issues = (await this.list<Issue>("work-items/")).filter(i => billingMonth(i) === month);
    const exact = issues.filter(i => i.name.trim().toLowerCase() === name.toLowerCase());
    if (exact.length === 1) return exact[0].id;
    if (exact.length > 1) throw Error("Ambiguous month");
    const created = await this.api("work-items/", "POST", {name});
    if (!created.ok) throw Error("Cannot create invoice month");
    return (await created.json()).id as string;
  }

  async upload(month: string, name: string, bytes: Buffer, bind: (id: string) => void) {
    const issue = await this.monthlyIssue(month);
    if (!uuid.test(issue)) throw Error("Invalid invoice issue");
    const path = "work-items/" + issue + "/attachments/";
    const init = await this.api(path, "POST", {name, type:"application/pdf", size:bytes.length});
    if (!init.ok) throw Error("Attachment initialization failed");
    const {upload_data, asset_id} = await init.json();
    const target = new URL(upload_data.url, origin);
    if (!uuid.test(asset_id) || target.origin !== origin || !/^\/uploads(?:\/|$)/.test(target.pathname)) {
      throw Error("Unexpected upload target");
    }
    const form = new FormData();
    for (const [field,value] of Object.entries(upload_data.fields)) {
      if (typeof value !== "string") throw Error("Invalid upload field");
      form.append(field,value);
    }
    form.append("file",new Blob([new Uint8Array(bytes)],{type:"application/pdf"}),name);
    const stored = await this.request(target,{method:"POST",body:form,redirect:"error",signal:AbortSignal.timeout(30000)});
    if (!stored.ok) throw Error("Storage rejected upload");
    // Save attribution before the attachment becomes visible, even if the PATCH response is lost.
    bind(asset_id);
    const confirmed = await this.api(path + asset_id + "/", "PATCH", {is_uploaded:true});
    if (!confirmed.ok) throw Error("Confirmation failed");
    const assets = await this.list<Asset>(path);
    if (!assets.some(a => a.id === asset_id && a.is_uploaded && !a.is_archived && !a.is_deleted)) throw Error("Unconfirmed attachment");
    return asset_id as string;
  }

  async pdf(file: Attachment) {
    const path = "work-items/" + file.issueId + "/attachments/" + file.id + "/";
    let result = await this.api(path);
    if (result.status === 302 || result.status === 307) {
      const target = new URL(result.headers.get("location") ?? "", origin);
      if (target.origin !== origin || !target.pathname.startsWith("/uploads/")) throw new Error("Unexpected storage");
      result = await this.request(target, { redirect: "error", signal: AbortSignal.timeout(20000) });
    }
    return readPdf(result);
  }
}

export const maxPdf = 16 * 1024 * 1024;
export async function readPdf(result: Response) {
  if (!result.ok || !result.body) throw new Error("Download failed");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of result.body) {
    bytes += chunk.length;
    if (bytes > maxPdf) throw new Error("Large file");
    chunks.push(Buffer.from(chunk));
  }
  const pdf = Buffer.concat(chunks);
  if (pdf.subarray(0, 5).toString() !== "%PDF-") throw new Error("Invalid PDF");
  return pdf;
}

export function pdfName(month: string, person: string, service: string, index: number) {
  const clean = (s: string) => s.replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 64);
  return [month, clean(person), clean(service), index].join("_") + ".pdf";
}

export async function archive(files: Attachment[], read: (file: Attachment) => Promise<Buffer>, name: (file: Attachment, index: number) => string) {
  const entries: Record<string, Buffer> = {};
  const hashes = new Set<string>();
  let total = 0;
  if (!files.length || files.length > 100) throw new Error("Invalid archive size");
  for (const file of files) {
    const bytes = await read(file);
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (hashes.has(hash)) continue;
    hashes.add(hash);
    total += bytes.length;
    if (total > 64 * 1024 * 1024) throw new Error("Large archive");
    entries[name(file, hashes.size)] = bytes;
  }
  return Buffer.from(zipSync(entries, { level: 0 }));
}
