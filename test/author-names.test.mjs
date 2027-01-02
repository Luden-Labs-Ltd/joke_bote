import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CommitStore } from "../dist/commit-store.js";
import { PayrollConflictError } from "../dist/payroll.js";

const month = "2025-01";
const repository = "example/repo";
const firstSha = "a".repeat(40);
const secondSha = "b".repeat(40);

function open(t) {
  const dir = mkdtempSync(join(tmpdir(), "manager-author-names-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "commits.sqlite");
  return { path, store: new CommitStore(path) };
}

function insert(store, sha, authorName, authorLogin) {
  return store.upsertCommit({
    repository, sha, message: "Implement filter", purpose: "feature", committedAt: `${month}-15T12:00:00Z`,
    authorName, authorLogin, url: `https://github.com/${repository}/commit/${sha}`,
  });
}

function profile(store, login) {
  return store.authors(month).find(author => author.github_login === login);
}

function payrollRow(store, id) {
  return store.payroll.list(month).find(person => person.id === id);
}

test("persists an explicit author name across imports and a new store connection", t => {
  const { path, store } = open(t);
  insert(store, firstSha, "Alice Github", "alice");
  const author = profile(store, "alice");
  assert.equal(store.commitDisplayName(repository, firstSha), undefined);
  assert.equal(store.commits({ author: author.id })[0].author_name, author.name);

  assert.throws(() => store.renameAuthor(author.id, author.name, "  "));
  store.renameAuthor(author.id, author.name, "Alice Example");
  assert.throws(() => store.renameAuthor(author.id, author.name, "Stale value"));
  assert.equal(store.commitDisplayName(repository, firstSha), "Alice Example");
  assert.equal(store.commitDisplayName("example/other", firstSha), undefined);

  const reopened = new CommitStore(path);
  assert.equal(insert(reopened, firstSha, "Alice From Git Again", "alice"), false);
  assert.equal(insert(reopened, secondSha, "Yet Another Git Name", "alice"), true);
  assert.deepEqual(reopened.authors(month).map(({ id, name, github_login }) => [id, name, github_login]), [
    [author.id, "Alice Example", "alice"],
  ]);
  assert.equal(payrollRow(reopened, author.id).name, "Alice Example");
  assert.equal(reopened.commitDisplayName(repository, secondSha), "Alice Example");
  assert.deepEqual(reopened.commits({ author: author.id }).map(commit => commit.author_name), ["Alice Example", "Alice Example"]);
  assert.deepEqual(reopened.authorActivity(author.id, month).recent.map(commit => commit.author_name), ["Alice Example", "Alice Example"]);
  assert.equal(reopened.authorCommitBySha(author.id, firstSha).author_name, "Alice Example");
});

test("shows an explicit root name on merged commits and restores the alias name after unmerge", t => {
  const { store } = open(t);
  insert(store, firstSha, "Alice Github", "alice");
  insert(store, secondSha, "Alice Work Github", "alice-work");
  const root = profile(store, "alice");
  const alias = profile(store, "alice-work");
  store.renameAuthor(alias.id, alias.name, "Alice Work");
  store.mergeAuthor(alias.id, root.id);
  assert.throws(() => store.renameAuthor(alias.id, "Alice Work", "Forbidden source rename"));

  store.renameAuthor(root.id, root.name, "Alice Example");
  assert.equal(profile(store, "alice").name, "Alice Example");
  assert.equal(payrollRow(store, root.id).name, "Alice Example");
  assert.equal(payrollRow(store, alias.id), undefined);
  assert.equal(store.commitDisplayName(repository, secondSha), "Alice Example");
  assert.deepEqual(store.commits({ author: root.id }).map(commit => commit.author_name), ["Alice Example", "Alice Example"]);
  assert.deepEqual(store.authorActivity(root.id, month).recent.map(commit => commit.author_name), ["Alice Example", "Alice Example"]);
  assert.equal(store.authorCommitBySha(root.id, secondSha).author_name, "Alice Example");

  store.unmergeAuthor(alias.id);
  assert.equal(profile(store, "alice-work").name, "Alice Work");
  assert.equal(payrollRow(store, alias.id).name, "Alice Work");
  assert.equal(store.commitDisplayName(repository, firstSha), "Alice Example");
  assert.equal(store.commitDisplayName(repository, secondSha), "Alice Work");
  assert.equal(store.authorCommitBySha(root.id, secondSha), undefined);
  assert.equal(store.authorCommitBySha(alias.id, secondSha).author_name, "Alice Work");
});

test("renames manual employees while keeping payouts and enforcing duplicates by role", t => {
  const { store } = open(t);
  const role = "Дизайнер";
  const id = store.payroll.addPerson(month, "София", role);
  const target = store.payroll.addPerson(month, "Мария", role);
  store.payroll.save(month, id, new URLSearchParams({
    action: "save", revision: payrollRow(store, id).revision, mode: "hourly", rate: "42,50", hours: "12,25",
  }));

  assert.throws(() => store.renameAuthor(id, "София", "мАрИя"));
  assert.equal(payrollRow(store, target).name, "Мария");
  assert.equal(payrollRow(store, id).name, "София");
  store.renameAuthor(id, "София", "София Петрова");
  const { name, role: savedRole, rate, hours, net } = payrollRow(store, id);
  assert.deepEqual({ name, savedRole, rate, hours, net }, {
    name: "София Петрова", savedRole: role, rate: 4250, hours: 1225, net: 52063,
  });
  assert.throws(() => store.payroll.addPerson(month, "СОФИЯ ПЕТРОВА", role), PayrollConflictError);
  const otherRole = store.payroll.addPerson(month, "София Петрова", "Менеджер");
  assert.notEqual(otherRole, id);
  assert.deepEqual(store.authors(month), []);
});

test("specialties persist without turning GitHub authors into manual staff or overriding names", t => {
  const { store, path } = open(t);
  insert(store, firstSha, "Alice", "alice");
  const { id } = profile(store, "alice");
  store.renameAuthor(id, "Alice", "Alice", { expected: "", value: " QA   Engineer " });
  const reopened = new CommitStore(path);
  const row = payrollRow(reopened, id);
  assert.equal(row.role, "QA Engineer");
  assert.equal(row.manual, false);
  assert.equal(profile(reopened, "alice").id, id);
  assert.equal(reopened.commitDisplayName(repository, firstSha), undefined);
  assert.throws(() => reopened.payroll.save(month, id, new URLSearchParams({ action: "archive", revision: row.revision })), /вручную/);
  assert.throws(() => store.renameAuthor(id, "Alice", "Other", { expected: "", value: "Dev" }), { statusCode: 409 });
  assert.throws(() => store.renameAuthor(id, "Alice", "Other", { expected: row.role, value: "x".repeat(101) }), { statusCode: 400 });
  store.renameAuthor(id, "Alice", "Alice", { expected: row.role, value: "" });
  assert.equal(payrollRow(store, id).role, null);
});

test("manual specialization changes apply across months and preserve duplicate protection", t => {
  const { store } = open(t);
  const id = store.payroll.addPerson(month, "Alex", "Design");
  store.payroll.addPerson(month, "Alex", "QA");
  const edit = value => store.renameAuthor(id, "Alex", "Alex", { expected: "Design", value });
  assert.throws(() => edit("qa"), { statusCode: 409 });
  edit("Video");
  assert.equal(store.payroll.list("2025-02").find(row => row.id === id).role, "Video");
  assert.throws(() => store.payroll.addPerson(month, "Alex", "Video"), PayrollConflictError);
  store.payroll.addPerson(month, "Alex", "Design");
});
