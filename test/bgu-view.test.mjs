import assert from "node:assert/strict";
import { test } from "node:test";
import { allDone, personal, summary } from "../dist/bgu-view.js";

const today = "2026-12-30";
const alex = { id: "alex", name: "Алекс" };
const lena = { id: "lena", name: "Лена" };
const board = "https://tracker.luden-labs.com/project/projects/4fc30268-8949-42aa-89f9-3be8638688ac/issues/";

const task = (number, overrides = {}) => ({
  id: `task-${number}`,
  number,
  name: `Задача ${number}`,
  due: today,
  group: "started",
  state: "In Progress",
  assignees: [alex.id],
  ...overrides,
});

test("personal reminders list only the member's open deadlines and separate overdue work", () => {
  const excluded = [
    task(103, { group: "completed", state: "Done" }),
    task(104, { group: "cancelled" }),
    task(105, { state: "In Review", due: "2026-12-28" }),
    task(106, { due: "2027-01-01" }),
    task(107, { due: "" }),
    task(108, { assignees: [lena.id] }),
    task(109, { assignees: [] }),
    task(110, { state: "In Review" }),
  ];
  assert.equal(personal(excluded, alex, today, 9), null);

  const message = personal([
    ...excluded,
    task(101, { name: "Проверить <видео>\nна телефоне", assignees: [alex.id, lena.id] }),
    task(102, { due: "2026-12-29" }),
  ], alex, today, 9);
  assert.match(message, /Алекс, напоминание.*09:00 \(30\.12\.2026\)/);
  assert.match(message, /Срок сегодня · всего 3, готово 1, на проверке 1, осталось 1/);
  assert.match(message, /Просрочено · 1/);
  assert.match(message, /Срок сегодня\n• BGU-101 Проверить <видео> на телефоне/);
  assert.match(message, /Просрочено\n• BGU-102.*29\.12\.2026/);
  assert.ok(message.includes("https://tracker.luden-labs.com/project/browse/BGU-101/"));
  assert.ok(message.endsWith(board));
  assert.doesNotMatch(message, /BGU-(?:10[3-9]|110)/);
});

test("summary counts shared tasks once globally and includes both owners and unassigned work", () => {
  const shared = task(201, { assignees: [alex.id, lena.id, alex.id] });
  const message = summary([
    shared,
    shared,
    task(202, { due: "2026-12-28", assignees: [] }),
    task(203, { group: "completed", state: "Завершено" }),
    task(204, { group: "started", state: "In Review", due: "2026-12-29" }),
    task(205, { group: "cancelled", state: "In Review" }),
    task(206, { group: "completed", state: "Done", due: "2026-12-29" }),
    task(207, { due: "2026-12-31" }),
    task(208, { state: "In Review", due: "2026-12-31" }),
    task(209, { state: "In Review", due: "" }),
    task(210, { state: "In Review", assignees: [lena.id] }),
  ], [alex, lena], today);

  assert.match(message, /Итого · осталось 1 из 3, готово 1, на проверке 1 · просрочено 1 · на проверке с прошедшим сроком 1/);
  assert.match(message, /Алекс · осталось 1 из 2, готово 1, на проверке 0 · на проверке с прошедшим сроком 1/);
  assert.match(message, /Лена · осталось 1 из 2, готово 0, на проверке 1/);
  assert.match(message, /Без исполнителя · осталось 0 из 0, готово 0, на проверке 0 · просрочено 1/);
  assert.match(message, /BGU-202.*без исполнителя/);
  assert.equal(message.match(/• BGU-201/g).length, 1);
  assert.doesNotMatch(message, /BGU-(?:20[3-9]|210)/);
});

test("allDone requires a completed deadline today and no actionable or review deadlines through today", () => {
  const completed = task(250, { group: "completed" });
  assert.equal(allDone([], alex, today), false);
  assert.equal(allDone([completed], lena, today), false);
  assert.equal(allDone([completed, task(251, { due: "2026-12-31", state: "In Review" })], alex, today), true);
  for (const blocker of [
    task(252),
    task(253, { due: "2026-12-29" }),
    task(254, { state: "In Review" }),
    task(255, { state: "In Review", due: "2026-12-29" }),
  ]) {
    assert.equal(allDone([completed, blocker], alex, today), false);
  }
});

test("large reports fit Telegram without breaking issue links or surrogate pairs", () => {
  const tasks = Array.from({ length: 100 }, (_, index) =>
    task(300 + index, { name: "📝".repeat(100) }));
  for (const message of [personal(tasks, alex, today, 18), summary(tasks, [alex], today)]) {
    assert.ok(message.length <= 4000);
    assert.match(message, /Срок сегодня · всего 100|Итого · осталось 100 из 100/);
    assert.match(message, /Полный список на доске Plane/);
    assert.ok(message.endsWith(board));
    assert.doesNotMatch(message, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    const links = message.split("\n").filter(line => line.includes("/browse/"));
    assert.ok(links.length > 0);
    assert.ok(links.every(url => /^https:\/\/tracker\.luden-labs\.com\/project\/browse\/BGU-\d+\/$/.test(url)));
  }
});

test("progress counts only completed deadlines today and separates review and overdue", () => {
  const overdue = task(20, {due:"2026-12-29"});
  const tasks = Array.from({length:7},(_,i)=>task(i, i<3 ? {group:"completed"} : i===3 ? {state:"In Review"} : {}));
  const text = personal([...tasks,overdue],alex,today,10);
  assert.match(text,/🟩🟩🟩🟩⬜⬜⬜⬜⬜⬜ 43% закрыто/);
  assert.match(text,/готово 3, на проверке 1, осталось 3/);
  assert.doesNotMatch(personal([overdue],alex,today,10),/%|NaN/);
  assert.match(personal([task(1)],alex,today,10),/⬜{10} 0% закрыто/);
  assert.match(personal([tasks[0],overdue],alex,today,10),/🟩{10} 100% закрыто/u);
});

test("manager sees each member's personal progress without a misleading zero for missing deadlines", () => {
  const tasks = [
    task(1, {group:"completed"}), task(2, {state:"In Review"}), task(3),
    task(4, {assignees:[lena.id], group:"completed"}),
    task(5, {assignees:["other"],due:"2026-12-29"}),
  ];
  const report = summary(tasks, [alex,lena,{id:"other",name:"Ира"}], today);
  const bar = personal(tasks,alex,today,10).split("\n")[1];
  assert.ok(report.includes("Алекс · осталось 1 из 3, готово 1, на проверке 1\n" + bar));
  assert.match(report,/Лена · .*\n🟩{10} 100% закрыто/u);
  assert.match(report,/Ира · На сегодня задач нет · просрочено 1/);
  assert.equal(report.match(/% закрыто/g).length,2);
});
