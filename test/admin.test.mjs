import { unzipSync } from "fflate";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { randomBytes, scryptSync } from "node:crypto";
import Database from "better-sqlite3";
import { CommitStore } from "../dist/commit-store.js";
import { handleAdmin } from "../dist/admin.js";
import { runHistory } from "../dist/github-history.js";
import { generateAuthorInsight } from "../dist/author-insight.js";
import { monthDays, nextMonth } from "../dist/month.js";

test("calendar months include their own first and last days in Minsk", () => {
  const folder = mkdtempSync(join(tmpdir(), "manager-month-"));
  try {
    const store = new CommitStore(join(folder, "commits.sqlite"));
    const insert = (sha, date) => store.upsertCommit({ purpose: "feature", repository: "org/app", sha: sha.repeat(40), message: sha, committedAt: date, authorName: "Alice", authorLogin: "alice", url: `https://github.com/org/app/commit/${sha}` });
    insert("a", "2026-10-31T20:59:59Z");
    insert("b", "2026-10-31T21:00:00Z");
    insert("c", "2026-11-30T20:59:59Z");
    insert("d", "2026-11-30T21:00:00Z");
    const id = store.authors("2026-11")[0].id;
    assert.equal(store.authors("2026-11")[0].month_commits, 2);
    assert.deepEqual(store.authorActivity(id, "2026-11").days.map((row) => row.day), ["2026-11-01", "2026-11-30"]);
    assert.equal(store.trend("2026-11").reduce((sum, row) => sum + row.commits, 0), 2);
    assert.equal(store.authors("2026-10")[0].month_commits, 1);
    assert.equal(store.authors("2026-12")[0].month_commits, 1);
    assert.equal(monthDays("2024-02").length, 29);
    assert.equal(nextMonth("2026-12"), "2027-01");
    store.saveAuthorInsight(id, "2026-11", "November", ["b".repeat(40)], 2);
    assert.equal(store.authorInsight(id, "2026-11")?.summary, "November");
    assert.equal(store.authorInsight(id, "2026-10"), undefined);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("statistics include only verified product changes while preserving full history", () => {
  const folder = mkdtempSync(join(tmpdir(), "manager-product-stats-"));
  try {
    const store = new CommitStore(join(folder, "commits.sqlite"));
    const month = "2026-11";
    const purposes = ["feature", "fix", "refactor", "performance", "maintenance", "tests", "docs", "tests_docs", "unknown", null];
    for (const [index, purpose] of purposes.entries()) {
      const sha = String.fromCharCode(97 + index).repeat(40);
      store.upsertCommit({ repository: "org/app", sha, message: `Change ${index}`, committedAt: "2026-11-14T12:00:00Z", authorName: "Alice", authorLogin: "alice", url: `https://github.com/org/app/commit/${sha}`, purpose });
    }
    const projectId = store.createProject("App");
    store.assignRepository("org/app", projectId);
    const id = store.authors(month)[0].id;
    assert.equal(store.authors(month)[0].month_commits, 4);
    assert.equal(store.authorActivity(id, month).recent.length, 4);
    assert.equal(store.projects(month).find((project) => project.id === projectId)?.commits, 4);
    assert.equal(store.trend(month).reduce((sum, row) => sum + row.commits, 0), 4);
    assert.equal(store.commits({ author: id }).length, purposes.length);
    store.setAnalysis("org/app", "f".repeat(40), "Добавлена возможность поиска.", "feature");
    assert.equal(store.authors(month)[0].month_commits, 5);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("legacy databases migrate without treating unclassified commits as product work", () => {
  const folder = mkdtempSync(join(tmpdir(), "manager-stats-migration-"));
  const path = join(folder, "commits.sqlite");
  try {
    const legacy = new Database(path);
    legacy.exec(`CREATE TABLE authors (id INTEGER PRIMARY KEY, identity_key TEXT UNIQUE NOT NULL, name TEXT NOT NULL, github_login TEXT, hidden INTEGER NOT NULL DEFAULT 0, merged_into INTEGER);
      CREATE TABLE repositories (full_name TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'pending', error TEXT, updated_at TEXT);
      CREATE TABLE commits (repository TEXT NOT NULL, sha TEXT NOT NULL, author_id INTEGER NOT NULL, message TEXT NOT NULL, committed_at TEXT NOT NULL, url TEXT NOT NULL, summary TEXT, PRIMARY KEY(repository, sha));
      CREATE TABLE monthly_author_insights (author_id INTEGER NOT NULL, month TEXT NOT NULL, summary TEXT NOT NULL, evidence TEXT NOT NULL, generated_at TEXT NOT NULL, commit_count INTEGER NOT NULL, PRIMARY KEY(author_id, month));
      INSERT INTO authors(id, identity_key, name) VALUES (1, 'github:alice', 'Alice');
      INSERT INTO repositories(full_name) VALUES ('org/app');
      INSERT INTO commits(repository, sha, author_id, message, committed_at, url, summary) VALUES ('org/app', '${"a".repeat(40)}', 1, 'Old commit', '2026-11-14T12:00:00Z', 'https://github.com/org/app/commit/a', 'Old summary');
      INSERT INTO monthly_author_insights(author_id, month, summary, evidence, generated_at, commit_count) VALUES (1, '2026-11', 'Old insight', '[]', '2026-11-14T12:00:00Z', 1);`);
    legacy.close();
    const store = new CommitStore(path);
    assert.equal(store.authors("2026-11")[0].month_commits, 0);
    assert.equal(store.commits({ author: 1 }).length, 1);
    assert.equal(store.authorInsight(1, "2026-11"), undefined);
    store.setAnalysis("org/app", "a".repeat(40), "Исправлено чтение данных.", "fix");
    assert.equal(store.authors("2026-11")[0].month_commits, 1);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("tree receipts remain usable after migrating a legacy delivery table", () => {
  const folder = mkdtempSync(join(tmpdir(), "manager-delivery-migration-"));
  const path = join(folder, "commits.sqlite");
  try {
    const legacy = new Database(path);
    legacy.exec("CREATE TABLE commit_deliveries (repository TEXT NOT NULL, sha TEXT NOT NULL, chat_id INTEGER NOT NULL, tree_sha TEXT, PRIMARY KEY(repository, sha, chat_id))");
    legacy.close();
    const store = new CommitStore(path);
    store.markCommitDelivered("org/app", "a".repeat(40), 42, "same-tree");
    assert.equal(store.wasTreeDelivered("org/app", "same-tree", 42), true);
    assert.equal(store.wasTreeDelivered("org/app", "other-tree", 42), false);
    store.markCommitDelivered("org/app", "b".repeat(40), 42, "dev-tree", "patch", "refs/heads/dev");
    const reopened = new CommitStore(path);
    assert.equal(reopened.wasPatchDelivered("org/app", "patch", 42, "refs/heads/main"), true);
    assert.equal(reopened.wasPatchDelivered("org/app", "patch", 42, "refs/heads/dev"), false);
    assert.equal(reopened.wasPatchDelivered("org/app", "patch", 42, "refs/tags/v1"), false);
    const db = new Database(path);
    db.exec("UPDATE commit_deliveries SET delivered_at = '2000-01-01T00:00:00Z' WHERE patch_hash = 'patch'");
    db.close();
    assert.equal(reopened.wasPatchDelivered("org/app", "patch", 42, "refs/heads/main"), false);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("product catalog groups repositories, keeps tracker-only projects and publishes reviewed drafts", () => {
  const folder = mkdtempSync(join(tmpdir(), "manager-projects-"));
  try {
    const path = join(folder, "commits.sqlite");
    const store = new CommitStore(path);
    const insert = (repository, sha) => store.upsertCommit({ purpose: "feature", repository, sha: sha.repeat(40), message: "Change", committedAt: "2026-11-14T12:00:00Z", authorName: "Alice", authorLogin: "alice", url: `https://github.com/${repository}/commit/${sha}` });
    insert("org/voice-api", "a");
    insert("org/voice-student", "b");
    insert("org/unmatched", "c");
    const voice = store.projects("2026-11").find((project) => project.name === "Voice");
    assert.equal(voice.commits, 2);
    assert.equal(voice.repositories.length, 2);
    assert.equal(voice.contributors, 1);
    assert.match(voice.description, /анализом чтения/);
    assert.match(voice.tracker_url, /tracker\.luden-labs\.com/);
    assert.equal(store.projects("2026-11").find((project) => project.name === "invoice").commits, 0);
    assert.deepEqual(store.unassignedRepositories(), ["org/unmatched"]);
    assert.equal(store.commits({ project: voice.id }).length, 2);
    store.assignRepository("org/unmatched", voice.id);
    assert.equal(store.projects("2026-11").find((project) => project.id === voice.id).commits, 3);
    store.saveProjectDraft(voice.id, "Черновик о продукте");
    assert.equal(store.projects("2026-11").find((project) => project.id === voice.id).description, voice.description);
    store.publishProjectDraft(voice.id);
    assert.equal(store.projects("2026-11").find((project) => project.id === voice.id).description, "Черновик о продукте");
    store.assignRepository("org/unmatched", null);
    assert.deepEqual(store.unassignedRepositories(), ["org/unmatched"]);
    store.assignRepository("org/voice-api", null);
    const ship = store.projects("2026-11").find((project) => project.name === "ship");
    store.updateProject(ship.id, ship.name, "", ship.tracker_url);
    const reopened = new CommitStore(path);
    assert.equal(reopened.projects("2026-11").find((project) => project.id === voice.id).description, "Черновик о продукте");
    assert.ok(reopened.unassignedRepositories().includes("org/voice-api"));
    assert.equal(reopened.projects("2026-11").find((project) => project.id === ship.id).description, "");
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("description migration replaces old generic copy and keeps manually edited projects", () => {
  const folder = mkdtempSync(join(tmpdir(), "manager-project-migration-"));
  try {
    const path = join(folder, "commits.sqlite");
    const store = new CommitStore(path);
    const projects = store.projects("2026-11");
    const retorno = projects.find((item) => item.name === "Retorno");
    const voice = projects.find((item) => item.name === "Voice");
    assert.match(retorno.description, /восстановление от зависимостей/);
    assert.match(retorno.tracker_context, /ментором/);
    store.updateProject(voice.id, voice.name, "Описание, написанное владельцем", voice.tracker_url, "Карточка трекера", "https://tracker.luden-labs.com/project/browse/VOICE-1/");
    const reopened = new CommitStore(path);
    const savedVoice = reopened.projects("2026-11").find((item) => item.id === voice.id);
    assert.equal(savedVoice.description, "Описание, написанное владельцем");
    assert.equal(savedVoice.tracker_context, "Карточка трекера");
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("commit storage deduplicates pushes, keeps authors and aggregates merged authors", () => {
  const folder = mkdtempSync(join(tmpdir(), "manager-bot-"));
  try {
    const store = new CommitStore(join(folder, "commits.sqlite"));
    const first = { purpose: "feature", repository: "Luden-Labs-Ltd/app", sha: "a".repeat(40), message: "First", committedAt: new Date().toISOString(), authorName: "Alice", authorLogin: "alice", url: "https://github.com/Luden-Labs-Ltd/app/commit/a" };
    assert.equal(store.upsertCommit(first), true);
    assert.equal(store.upsertCommit(first), false);
    assert.equal(store.markWebhookSeen(first.repository, first.sha), true);
    assert.equal(store.markWebhookSeen(first.repository, first.sha), false);
    assert.equal(store.wasCommitDelivered(first.repository, first.sha, -100), false);
    store.markCommitDelivered(first.repository, first.sha, -100);
    assert.equal(store.wasCommitDelivered(first.repository, first.sha, -100), true);
    assert.equal(store.wasCommitDelivered(first.repository, first.sha, -101), false);
    assert.equal(store.wasTreeDelivered(first.repository, "tree-bgu-160", -100), false);
    store.markCommitDelivered(first.repository, first.sha, -100, "tree-bgu-160");
    assert.equal(store.wasTreeDelivered(first.repository, "tree-bgu-160", -100), true);
    assert.equal(store.wasTreeDelivered(first.repository, "tree-bgu-160", -101), false);
    assert.equal(store.wasTreeDelivered("Luden-Labs-Ltd/other", "tree-bgu-160", -100), false);
    store.upsertCommit({ purpose: "feature", ...first, sha: "b".repeat(40), authorName: "Alice Work", authorLogin: "alice-work" });
    const authors = store.authors();
    assert.equal(authors.length, 2);
    store.mergeAuthor(authors[1].id, authors[0].id);
    assert.equal(store.commits({ author: authors[0].id }).length, 2);
    store.setHidden(authors[0].id, true);
    assert.equal(store.trend(new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 7)).reduce((sum, row) => sum + row.commits, 0), 0);
    store.unmergeAuthor(authors[1].id);
    assert.equal(store.authors().find((author) => author.id === authors[1].id).merged_into, null);
    store.upsertCommit({ purpose: "feature", ...first, sha: "f".repeat(40), authorName: "Alice Home", authorLogin: "alice-home" });
    const third = store.authors().find((author) => author.github_login === "alice-home");
    store.mergeAuthor(third.id, authors[1].id);
    store.mergeAuthor(authors[1].id, authors[0].id);
    assert.equal(store.commits({ author: authors[0].id }).length, 3);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("admin requires login and CSRF for changes", async () => {
  const folder = mkdtempSync(join(tmpdir(), "manager-admin-"));
  const salt = randomBytes(16);
  const config = { email: "admin@example.com", passwordHash: `${salt.toString("hex")}:${scryptSync("test-password", salt, 64).toString("hex")}`, sessionSecret: randomBytes(32).toString("hex") };
  const store = new CommitStore(join(folder, "commits.sqlite"));
  store.upsertCommit({ purpose: "feature", repository: "Luden-Labs-Ltd/app", sha: "c".repeat(40), message: "A commit", committedAt: "2025-01-02T12:00:00Z", authorName: "Alice", authorLogin: "alice", url: "https://github.com/Luden-Labs-Ltd/app/commit/c" });
  const server = createServer((request, response) => { void handleAdmin(request, response, store, config); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const protectedPage = await fetch(`${base}/admin`, { redirect: "manual" });
    assert.equal(protectedPage.status, 303);
    const login = await fetch(`${base}/admin/login`, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ email: config.email, password: "test-password" }) });
    assert.equal(login.status, 303);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const page = await fetch(`${base}/admin/people`, { headers: { Cookie: cookie } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Alice/);
    const badPost = await fetch(`${base}/admin/hide`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ id: String(store.authors()[0].id), hidden: "1" }) });
    assert.equal(badPost.status, 403);
    const csrf = html.match(/name="csrf" value="([a-f0-9]+)"/)[1];
    const payroll = base + "/admin/payroll";
    const invoice = payroll + "/invoice?month=2025-01";
    assert.equal((await fetch(invoice, { redirect: "manual" })).status, 303);
    const headers = { Cookie: cookie };
    const payrollPage = await fetch(payroll + "?month=2025-01", { headers });
    assert.equal(payrollPage.headers.get("cache-control"), "no-store");
    const formHtml = await payrollPage.text();
    assert.match(formHtml, /Alice/);
    assert.match(formHtml, /23 × 8 ч = 184 ч/);
    assert.match(formHtml, /name="hours" inputmode="decimal" value="184"/);
    const inactive = await (await fetch(payroll + "?month=2025-02", { headers })).text();
    assert.doesNotMatch(inactive, /Alice/);
    assert.match(inactive, /20 × 8 ч = 160 ч/);
    const revision = formHtml.match(/name="revision" value="([^"]*)"/)[1];
    const id = String(store.authors()[0].id);
    const save = (patch = {}) => fetch(payroll, { method: "POST", redirect: "manual", headers,
      body: new URLSearchParams({ csrf, id, revision, month: "2025-01", action: "save", mode: "hourly", rate: "8", hours: "125", ...patch }) });
    assert.match(formHtml, /Рассчитать всех/);
    const batch = { action: "calculate-all", batchRevision: formHtml.match(/name="batchRevision" value="([^"]+)"/)[1] };
    assert.equal((await save({ ...batch, csrf: "" })).status, 403);
    assert.equal((await save(batch)).headers.get("location"), "/admin/payroll?month=2025-01&calculated=0");
    assert.equal((await save({ csrf: "" })).status, 403);
    assert.equal((await save({ month: "bad" })).status, 400);
    assert.equal((await fetch(invoice, { headers })).status, 404);
    assert.equal((await save()).status, 303);
    const saved = await (await fetch(payroll + "?month=2025-01", { headers })).text();
    assert.match(saved, /name="hours" inputmode="decimal" value="125"/);
    assert.equal((await save({ rate: "16" })).status, 409);
    assert.equal((await fetch(invoice + "&id=999", { headers })).status, 404);
    for (const path of [invoice, invoice + "&id=" + id]) {
      const bill = await (await fetch(path, { headers })).text();
      assert.match(bill, /125 h × 8.00 USD/);
      assert.match(bill, />1000\.00 USD</);
      assert.match(bill, /Округление<strong>-\$0\.11</);
      assert.match(bill, />1111 USD</);
    }
    const add = { action: "add", name: "Video <QA>", role: "Motion & Design" };
    assert.equal((await save({ ...add, csrf: "" })).status, 403);
    const created = await save(add);
    assert.equal(created.status, 303);
    const manualId = Number(new URL(created.headers.get("location"), base).searchParams.get("edit"));
    assert.ok(manualId > 0);
    assert.equal(store.authors().length, 1);
    assert.throws(() => store.mergeAuthor(Number(id), manualId));
    const manualPage = await (await fetch(base + created.headers.get("location"), { headers })).text();
    assert.match(manualPage, /<details open><summary><strong>Video &lt;QA&gt;/);
    assert.match(manualPage, /Motion &amp; Design/);
    const manual = store.payroll.list("2025-01").find(row => row.id === manualId);
    assert.equal((await save({ id: String(manualId), revision: manual.revision, mode: "fixed", rate: "200" })).status, 303);
    const individual = await (await fetch(invoice + "&id=" + manualId, { headers })).text();
    assert.match(individual, /Video &lt;QA&gt; · Motion &amp; Design/);
    assert.match(individual, />222 USD</);
    assert.match(await (await fetch(invoice, { headers })).text(), />1333 USD</);
    const exportPage = await (await fetch(payroll + "?month=2025-01", { headers })).text();
    const archive = base + exportPage.match(/href="(\/admin\/payroll\/archive[^"]+)"/)[1].replaceAll("&amp;", "&");
    assert.equal((await fetch(archive, { redirect: "manual" })).status, 303);
    assert.equal((await fetch(archive.replace("2025-01", "bad"), { headers })).status, 400);
    assert.equal((await fetch(archive.replace("2025-01", "2024-12"), { headers })).status, 404);
    const download = await fetch(archive, { headers });
    assert.equal(download.headers.get("content-type"), "application/zip");
    assert.equal(download.headers.get("cache-control"), "no-store");
    const files = unzipSync(new Uint8Array(await download.arrayBuffer()));
    assert.equal(Object.keys(files).length, 2);
    for (const [filename, bytes] of Object.entries(files)) {
      assert.match(filename, /^Invoice (Alice|Video QA) 2025-01-\d+\.pdf$/);
      assert.equal(Buffer.from(bytes.slice(0, 5)).toString(), "%PDF-");
    }
    assert.match(exportPage, /<textarea[^>]*>[^<]*Video &lt;QA&gt; \(Motion &amp; Design\): \$222/);
    assert.match(exportPage, /Итого к оплате: \$1\s333/);
    assert.doesNotMatch(exportPage, /report-language|Invoices for/);
    assert.match(exportPage, /Округление за месяц<strong>-\$0\.33/);
    const rename = (patch = {}) => fetch(base + "/admin/people/rename", { method: "POST", redirect: "manual", headers,
      body: new URLSearchParams({ csrf, month: "2025-01", id, source: "payroll", expected: "Alice", name: "Alice <Smith>", ...patch }) });
    assert.equal((await rename({ csrf: "" })).status, 403);
    assert.equal((await rename({ name: "   " })).status, 400);
    assert.equal((await rename({ name: "Alice", expectedRole: "", role: "QA <Team>" })).status, 303);
    assert.equal((await fetch(archive, { headers })).status, 409);
    for (const path of [payroll + "?month=2025-01", base + "/admin/people/" + id]) {
      const page = await (await fetch(path, { headers })).text();
      assert.match(page, /name="role" value="QA &lt;Team&gt;"/);
      if (path.startsWith(payroll)) assert.match(page, /<textarea[^>]*>[^<]*Alice \(QA &lt;Team&gt;\): \$1\s111/);
    }
    assert.equal((await rename()).headers.get("location"), `/admin/payroll?month=2025-01&edit=${id}#pay-${id}`);
    assert.equal((await rename()).status, 409);
    assert.equal((await fetch(archive, { headers })).status, 409);
    for (const path of [invoice, payroll + "?month=2025-01", base + "/admin/people/" + id, base + "/admin/commits", base + "/admin?month=2025-01"]) {
      const content = await (await fetch(path, { headers })).text();
      assert.match(content, /Alice &lt;Smith&gt;/);
      assert.doesNotMatch(content, /Alice <Smith>/);
    }
    assert.equal((await rename({ expected: "Alice <Smith>", name: "Alice Smith", source: "profile" })).headers.get("location"),
      `/admin/people/${id}?month=2025-01`);
    const goodPost = await fetch(`${base}/admin/hide`, { method: "POST", redirect: "manual", headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, id: String(store.authors()[0].id), hidden: "1" }) });
    assert.equal(goodPost.status, 303);
    assert.equal(store.authors()[0].hidden, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(folder, { recursive: true, force: true });
  }
});

test("history scans each branch and deduplicates shared commits", async () => {
  const folder = mkdtempSync(join(tmpdir(), "manager-history-"));
  const store = new CommitStore(join(folder, "commits.sqlite"));
  const originalFetch = globalThis.fetch;
  const sha = "e".repeat(40);
  const paths = [];
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    paths.push(url.pathname + url.search);
    let body;
    if (url.pathname === "/orgs/Luden-Labs-Ltd/repos") body = [{ full_name: "Luden-Labs-Ltd/demo" }];
    else if (url.pathname.endsWith("/branches")) body = [{ name: "main", commit: { sha } }, { name: "dev", commit: { sha } }];
    else if (url.pathname.endsWith("/commits")) body = [{ sha, html_url: `https://github.com/Luden-Labs-Ltd/demo/commit/${sha}`, author: { login: "alice" }, commit: { message: "Shared commit", author: { name: "Alice", email: "alice@example.com", date: new Date().toISOString() }, committer: { date: new Date().toISOString() } } }];
    else throw new Error(`Unexpected URL ${url}`);
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    await runHistory(store, "fake-token", "Luden-Labs-Ltd");
    assert.equal(store.commits({}).length, 1);
    assert.equal(store.branches().filter((branch) => branch.status === "complete").length, 2);
    assert.equal(store.repositories()[0].status, "complete");
    assert.ok(paths.some((path) => path.includes(`sha=${sha}`)));
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(folder, { recursive: true, force: true });
  }
});

test("history reconciles a changed branch even when the newest webhook commit is already stored", async () => {
  const folder = mkdtempSync(join(tmpdir(), "manager-reconcile-"));
  const store = new CommitStore(join(folder, "commits.sqlite"));
  const originalFetch = globalThis.fetch;
  const oldSha = "1".repeat(40), missedSha = "2".repeat(40), headSha = "3".repeat(40);
  let currentHead = oldSha;
  const requested = [];
  const commit = (sha) => ({ sha, html_url: `https://github.com/org/app/commit/${sha}`, author: { login: "alice" }, commit: { message: sha, author: { name: "Alice", email: "alice@example.com", date: "2026-11-01T12:00:00Z" }, committer: { date: "2026-11-01T12:00:00Z" } } });
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === "/orgs/org/repos") return Response.json([{ full_name: "org/app" }]);
    if (url.pathname.endsWith("/branches")) return Response.json([{ name: "main", commit: { sha: currentHead } }]);
    if (url.pathname.endsWith("/commits")) {
      requested.push(url.searchParams.get("sha"));
      return Response.json(currentHead === oldSha ? [commit(oldSha)] : [commit(headSha), commit(missedSha), commit(oldSha)]);
    }
    throw new Error(`Unexpected URL ${url}`);
  };
  try {
    await runHistory(store, "token", "org");
    assert.equal(store.commits({}).length, 1);
    currentHead = headSha;
    store.upsertCommit({ purpose: "feature", repository: "org/app", sha: headSha, message: "webhook", committedAt: "2026-11-03T12:00:00Z", authorName: "Alice", authorLogin: "alice", url: `https://github.com/org/app/commit/${headSha}` });
    await runHistory(store, "token", "org");
    assert.equal(store.commits({}).length, 3);
    assert.equal(store.branches()[0].status, "complete");
    assert.deepEqual(requested, [oldSha, headSha]);
    await runHistory(store, "token", "org");
    assert.deepEqual(requested, [oldSha, headSha]);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(folder, { recursive: true, force: true });
  }
});

test("empty repositories finish discovery without a permanent loading notice", async () => {
  const folder = mkdtempSync(join(tmpdir(), "manager-empty-repo-"));
  const store = new CommitStore(join(folder, "commits.sqlite"));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === "/orgs/org/repos") return Response.json([{ full_name: "org/empty" }]);
    if (url.pathname === "/repos/org/empty/branches") return Response.json([]);
    throw new Error(`Unexpected URL ${url}`);
  };
  try {
    await runHistory(store, "token", "org");
    assert.equal(store.repositories().find((repo) => repo.full_name === "org/empty").status, "complete");
    assert.deepEqual(store.branches(), []);
  } finally { globalThis.fetch = originalFetch; rmSync(folder, { recursive: true, force: true }); }
});

test("dashboard ranks merged authors and profile counts active days and projects", async () => {
  const folder = mkdtempSync(join(tmpdir(), "manager-ranking-"));
  const store = new CommitStore(join(folder, "commits.sqlite"));
  const config = { email: "admin@example.com", passwordHash: "unused:unused", sessionSecret: randomBytes(32).toString("hex") };
  const server = createServer((request, response) => { void handleAdmin(request, response, store, config); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const now = new Date().toISOString();
    const insert = (sha, name, login, repository, message = `${name} change`) => store.upsertCommit({ purpose: "feature", repository, sha: sha.repeat(40), message, committedAt: now, authorName: name, authorLogin: login, url: `https://github.com/${repository}/commit/${sha}` });
    insert("a", "Alice", "alice", "org/app");
    insert("b", "Alice Work", "alice-work", "org/api");
    insert("e", "Alice Work", "alice-work", "org/api", "Refactor auth\n\nUpdated token validation");
    insert("c", "Bob", "bob", "org/other");
    insert("d", "Hidden Bot", "bot", "org/app");
    store.upsertCommit({ repository: "org/api", sha: "f".repeat(40), message: "Docs only", committedAt: now, authorName: "Alice Work", authorLogin: "alice-work", url: "https://github.com/org/api/commit/f", purpose: "docs" });
    store.setSummary("org/api", "b".repeat(40), "Изменена авторизация проекта.");
    store.setCommitStats("org/api", "b".repeat(40), { additions: 42, deletions: 7, changedFiles: 3 });
    const people = store.authors();
    const alice = people.find((person) => person.github_login === "alice");
    store.mergeAuthor(people.find((person) => person.github_login === "alice-work").id, alice.id);
    store.setHidden(people.find((person) => person.github_login === "bot").id, true);
    const activity = store.authorActivity(alice.id);
    assert.equal(activity.activeDays, 1);
    assert.equal(activity.repositoryCount, 2);
    assert.equal(activity.recent.length, 3);
    assert.equal(activity.recent.find((commit) => commit.sha === "b".repeat(40)).additions, 42);
    assert.equal(store.recentCommitsNeedingStats(alice.id).length, 2);
    const cookie = `admin_session=${Date.now() + 100_000}.nonce`;
    const { createHmac } = await import("node:crypto");
    const signed = `${cookie}.${createHmac("sha256", config.sessionSecret).update(cookie.slice(14)).digest("hex")}`;
    const base = `http://127.0.0.1:${server.address().port}`;
    const home = await (await fetch(`${base}/admin`, { headers: { Cookie: signed } })).text();
    assert.match(home, /Топ сотрудников/);
    assert.match(home, /Изменений продукта/);
    assert.match(home, /1 активный день/);
    assert.ok(home.indexOf("Alice</strong>") < home.indexOf("Bob</strong>"));
    assert.doesNotMatch(home, /Hidden Bot/);
    const profile = await (await fetch(`${base}/admin/people/${alice.id}`, { headers: { Cookie: signed } })).text();
    assert.match(profile, /Активных дней/);
    assert.match(profile, /org\/api/);
    assert.match(profile, /Все активные дни ·/);
    assert.match(profile, new RegExp(`/admin/commits\\?author=${alice.id}&amp;from=\\d{4}-\\d{2}-\\d{2}&amp;to=\\d{4}-\\d{2}-\\d{2}`));
    assert.match(profile, /3 файла · <span>\+42<\/span> \/ <span>−7<\/span> строк/);
    assert.match(profile, /Updated token validation/);
    assert.doesNotMatch(profile, /Docs only/);
    assert.match(profile, new RegExp(`/admin/commits\\?author=${alice.id}&amp;repository=org%2Fapi`));
    const historyResponse = await fetch(`${base}/admin/commits?author=${alice.id}&repository=org%2Fapi`, { headers: { Cookie: signed } });
    const history = await historyResponse.text();
    assert.match(history, /Изменена авторизация проекта/);
    assert.match(history, /Updated token validation/);
    assert.match(history, /Docs only/);
    assert.match(history, /\+42/);
    assert.match(history, /<option value="org\/api" selected>/);
    assert.match(history, /<option value="org\/app"/);
    assert.doesNotMatch(history, /<option value="org\/other"/);
    assert.doesNotMatch(history, /Bob change/);
    assert.match(historyResponse.headers.get("content-security-policy"), /script-src 'sha256-/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(folder, { recursive: true, force: true });
  }
});

test("failed insight generation leaves the saved summary intact", async () => {
  const folder = mkdtempSync(join(tmpdir(), "manager-insight-"));
  const store = new CommitStore(join(folder, "commits.sqlite"));
  const originalFetch = globalThis.fetch;
  try {
    store.upsertCommit({ purpose: "feature", repository: "org/app", sha: "e".repeat(40), message: "Fix auth", committedAt: new Date().toISOString(), authorName: "Alice", authorLogin: "alice", url: "https://github.com/org/app/commit/e" });
    const id = store.authors()[0].id;
    store.saveAuthorInsight(id, new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 7), "Предыдущий итог", ["e".repeat(40)], 1);
    globalThis.fetch = async () => new Response("failure", { status: 503 });
    await assert.rejects(generateAuthorInsight("Alice", store.authorActivity(id), "key", "model"), /503/);
    assert.equal(store.authorInsight(id).summary, "Предыдущий итог");
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(folder, { recursive: true, force: true });
  }
});

test("employee profile loads and caches size of historical commits", async () => {
  const folder = mkdtempSync(join(tmpdir(), "manager-size-"));
  const store = new CommitStore(join(folder, "commits.sqlite"));
  const config = { email: "admin@example.com", passwordHash: "unused:unused", sessionSecret: randomBytes(32).toString("hex"), githubApiToken: "fake-token" };
  const sha = "a".repeat(40);
  store.upsertCommit({ purpose: "feature", repository: "org/app", sha, message: "Fix search\n\nHandle empty results", committedAt: new Date().toISOString(), authorName: "Alice", authorLogin: "alice", url: `https://github.com/org/app/commit/${sha}` });
  store.upsertCommit({ purpose: "feature", repository: "org/app", sha: "b".repeat(40), message: "Old release", committedAt: new Date(Date.now() - 40 * 86_400_000).toISOString(), authorName: "Alice", authorLogin: "alice", url: `https://github.com/org/app/commit/${"b".repeat(40)}` });
  const server = createServer((request, response) => { void handleAdmin(request, response, store, config); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const originalFetch = globalThis.fetch;
  let githubCalls = 0;
  globalThis.fetch = async (input, options) => {
    if (String(input).startsWith("https://api.github.com/")) {
      githubCalls += 1;
      assert.match(String(input), /org\/app\/commits\/[ab]{40}/);
      return new Response(JSON.stringify({ stats: { additions: 124, deletions: 9 }, files: [{}, {}] }), { status: 200 });
    }
    return originalFetch(input, options);
  };
  try {
    const { createHmac } = await import("node:crypto");
    const session = `${Date.now() + 100_000}.nonce`;
    const cookie = `admin_session=${session}.${createHmac("sha256", config.sessionSecret).update(session).digest("hex")}`;
    const url = `http://127.0.0.1:${server.address().port}/admin/people/${store.authors()[0].id}`;
    const first = await (await fetch(url, { headers: { Cookie: cookie } })).text();
    assert.match(first, /2 файла · <span>\+124<\/span> \/ <span>−9<\/span> строк/);
    assert.match(first, /Handle empty results/);
    await fetch(url, { headers: { Cookie: cookie } });
    assert.equal(githubCalls, 1);
    const history = await (await fetch(`http://127.0.0.1:${server.address().port}/admin/commits?author=${store.authors()[0].id}`, { headers: { Cookie: cookie } })).text();
    assert.match(history, /Old release/);
    assert.match(history, /2 файла · <span>\+124<\/span> \/ <span>−9<\/span> строк/);
    assert.equal(githubCalls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise((resolve) => server.close(resolve));
    rmSync(folder, { recursive: true, force: true });
  }
});

test("insight accepts only evidence from supplied commits", async () => {
  const folder = mkdtempSync(join(tmpdir(), "manager-insight-evidence-"));
  const store = new CommitStore(join(folder, "commits.sqlite"));
  const originalFetch = globalThis.fetch;
  try {
    const sha = "f".repeat(40);
    store.upsertCommit({ purpose: "feature", repository: "org/app", sha, message: "Fix auth", committedAt: new Date().toISOString(), authorName: "Alice", authorLogin: "alice", url: "https://github.com/org/app/commit/f" });
    globalThis.fetch = async (_url, options) => {
      const request = JSON.parse(options.body);
      assert.match(request.contents[0].parts[0].text, /Не оценивай эффективность/);
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ summary: "Исправляла авторизацию в org/app.", evidence: ["0".repeat(12), sha.slice(0, 12)] }) }] } }] }), { status: 200 });
    };
    const insight = await generateAuthorInsight("Alice", store.authorActivity(store.authors()[0].id), "key", "model");
    assert.equal(insight.summary, "Исправляла авторизацию в org/app.");
    assert.deepEqual(insight.evidence, [sha]);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(folder, { recursive: true, force: true });
  }
});
