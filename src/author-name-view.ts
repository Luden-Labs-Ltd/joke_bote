export function authorNameForm(person: { id: number; name: string; role: string | null }, month: string, csrf: string,
  source: "profile" | "payroll", escape: (text: string) => string) {
  const name = escape(person.name);
  const role = escape(person.role ?? "");
  return `<details class="name-editor"><summary>Изменить имя и специализацию</summary>
    <p class="muted">Изменения действуют во всех месяцах. Имя обновится в истории коммитов, специализация попадёт в личный инвойс. Сначала сохраните другие изменения на странице.</p>
    <form class="filters" action="/admin/people/rename" method="post">
      <input type="hidden" name="csrf" value="${csrf}">
      <input type="hidden" name="month" value="${month}">
      <input type="hidden" name="source" value="${source}">
      <input type="hidden" name="id" value="${person.id}">
      <input type="hidden" name="expected" value="${name}">
      <label>Имя и фамилия<input name="name" value="${name}" maxlength="100" required></label>
      <input type="hidden" name="expectedRole" value="${role}">
      <label>Специализация<input name="role" value="${role}" maxlength="100" placeholder="Например, QA"></label>
      <button>Сохранить профиль</button>
    </form></details>`;
}
