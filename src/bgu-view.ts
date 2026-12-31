import { initialTrackerSources } from "./project-seeds.js";

export type Task = {
  id: string;
  number: number;
  name: string;
  due: string;
  group: string;
  state: string;
  assignees: string[];
};

export type Member = { id: string; name: string };

const project = "BGU Entrepreneurship";
const board = initialTrackerSources[project].url;
const issueBase = new URL("/project/browse/", board).href;
const messageLimit = 4000;

function partition(tasks: Task[], today: string) {
  const categories = { overdue: [] as Task[], dueToday: [] as Task[], done: [] as Task[], review: [] as Task[] };
  const uniqueTasks = new Map(tasks.map(task => [task.id, task]));
  for (const task of uniqueTasks.values()) {
    const group = task.group.trim().toLowerCase();
    if (group === "cancelled" || !/^\d{4}-\d{2}-\d{2}$/.test(task.due) || task.due > today) continue;
    if (group === "completed") {
      if (task.due === today) categories.done.push(task);
    } else if (task.state.trim().toLowerCase() === "in review") {
      categories.review.push(task);
    } else if (task.due === today) {
      categories.dueToday.push(task);
    } else {
      categories.overdue.push(task);
    }
  }
  for (const list of Object.values(categories)) {
    list.sort((a, b) => a.due.localeCompare(b.due) || a.number - b.number);
  }
  return categories;
}

type Categories = ReturnType<typeof partition>;

function shortText(value: string, limit: number): string {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length <= limit ? line : `${line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

function dateLabel(date: string): string {
  return date.split("-").reverse().join(".");
}

function workItemLines(title: string, tasks: Task[]): string[] {
  return tasks.map((task, index) => {
    const key = `BGU-${task.number}`;
    const deadline = ` (срок ${dateLabel(task.due)})`;
    const unassigned = task.assignees.length === 0 ? " · без исполнителя" : "";
    const item = `• ${key} ${shortText(task.name, 120)}${deadline}${unassigned}\n${issueBase}${key}/`;
    return index === 0 ? `\n${title}\n${item}` : item;
  });
}

function message(heading: string, lines: string[]): string {
  const footer = `\n\nДоска Plane\n${board}`;
  const complete = [heading, ...lines].join("\n") + footer;
  if (complete.length <= messageLimit) return complete;

  const shortenedFooter = `\n\n… Полный список на доске Plane\n${board}`;
  let body = heading;
  for (const line of lines) {
    if (body.length + 1 + line.length + shortenedFooter.length > messageLimit) break;
    body += `\n${line}`;
  }
  return body + shortenedFooter;
}

function progress(done: number, total: number): string {
  if (!total) return "На сегодня задач нет";
  const ratio = done / total;
  const filled = done === total ? 10 : Math.min(9, Math.round(10 * ratio));
  const percent = done === total ? 100 : Math.min(99, Math.round(100 * ratio));
  return `${"🟩".repeat(filled)}${"⬜".repeat(10 - filled)} ${percent}% закрыто`;
}

export function personal(tasks: Task[], member: Member, today: string, hour: number): string | null {
  const { overdue, dueToday, done, review } = memberTasks(tasks, member, today);
  if (!overdue.length && !dueToday.length) return null;

  const time = `${String(hour).padStart(2, "0")}:00`;
  const inReview = review.filter(task => task.due === today).length;
  const total = dueToday.length + done.length + inReview;
  const heading = [
    `${shortText(member.name, 80)}, напоминание по ${project} на ${time} (${dateLabel(today)})`,
    progress(done.length, total),
    ...(total ? [`Срок сегодня · всего ${total}, готово ${done.length}, на проверке ${inReview}, осталось ${dueToday.length}`] : []),
    `Просрочено · ${overdue.length}`,
  ].join("\n");
  return message(heading, [
    ...workItemLines("Срок сегодня", dueToday),
    ...workItemLines("Просрочено", overdue),
  ]);
}

function memberTasks(tasks: Task[], member: Member, today: string): Categories {
  return partition(tasks.filter(task => task.assignees.includes(member.id)), today);
}

export function allDone(tasks: Task[], member: Member, today: string): boolean {
  const { overdue, dueToday, done, review } = memberTasks(tasks, member, today);
  return done.length > 0 && !dueToday.length && !overdue.length && !review.length;
}

function counts(categories: Categories, today: string, includes: (task: Task) => boolean, showProgress = false): string {
  const { dueToday, overdue, done, review } = categories;
  const openToday = dueToday.filter(includes).length;
  const doneToday = done.filter(includes).length;
  const inReview = review.filter(includes);
  const inReviewToday = inReview.filter(task => task.due === today).length;
  const totalToday = openToday + doneToday + inReviewToday;
  const late = overdue.filter(includes).length;
  const lateInReview = inReview.length - inReviewToday;
  const parts = [`осталось ${openToday} из ${totalToday}, готово ${doneToday}, на проверке ${inReviewToday}`];
  if (showProgress && !totalToday) parts[0] = progress(0, 0);
  if (late) parts.push(`просрочено ${late}`);
  if (lateInReview) parts.push(`на проверке с прошедшим сроком ${lateInReview}`);
  const bar = showProgress && totalToday ? "\n" + progress(doneToday, totalToday) : "";
  return parts.join(" · ") + bar;
}

export function summary(tasks: Task[], members: Member[], today: string): string {
  const categories = partition(tasks, today);
  const { overdue, dueToday, done, review } = categories;
  const heading = [
    `${project} · сводка на ${dateLabel(today)}`,
    "Сроки на сегодня",
    `Итого · ${counts(categories, today, () => true)}`,
  ].join("\n");
  const roster = new Map(members.map(member => [member.id, member.name]));
  const unassigned = (task: Task) => task.assignees.length === 0;
  const unknown = (task: Task) => task.assignees.some(id => !roster.has(id));
  const relevant = [...overdue, ...dueToday, ...done, ...review];
  const people = [...roster].map(([id, name]) =>
    `${shortText(name, 80)} · ${counts(categories, today, task => task.assignees.includes(id), true)}`);
  people.push(`Без исполнителя · ${counts(categories, today, unassigned)}`);
  if (relevant.some(unknown)) people.push(`Исполнители вне списка · ${counts(categories, today, unknown)}`);

  return message(heading, [
    ...people.map(line => "\n" + line),
    ...workItemLines("Просрочено", overdue),
    ...workItemLines("Срок сегодня", dueToday),
  ]);
}
