export function authorNameForm(person: { id: number; name: string }, month: string, csrf: string,
  source: "profile" | "payroll", escape: (text: string) => string) {
  const name = escape(person.name);
  return `<details class="name-editor"><summary>Изменить имя</summary>
    <p class="muted">Имя изменится во всех месяцах, в истории коммитов и инвойсах. Сначала сохраните другие изменения на странице.</p>
    <form class="filters" action="/admin/people/rename" method="post">
      <input type="hidden" name="csrf" value="${csrf}">
      <input type="hidden" name="month" value="${month}">
      <input type="hidden" name="source" value="${source}">
      <input type="hidden" name="id" value="${person.id}">
      <input type="hidden" name="expected" value="${name}">
      <label>Имя и фамилия<input name="name" value="${name}" maxlength="100" required></label>
      <button>Сохранить имя</button>
    </form></details>`;
}
