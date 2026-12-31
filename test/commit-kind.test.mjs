import test from "node:test";
import assert from "node:assert/strict";
import { classifyCommitFiles, commitKindLabel, fileKind, filesFromWebhook, formatCodeDiff, formatQaRuntimeDiff, formatSupportDiff, hasUnavailableCodeDiff, hasUnavailableSupportDiff, isCommentOnlyCommit, isEmptyCommitDiff, summarizeUnverifiedDiff } from "../dist/commit-kind.js";

test("Maestro device flows are tests even when their YAML files are outside a test directory", () => {
  const files = [
    { filename: "apps/mobile/.maestro/device/entry.yaml" },
    { filename: "apps/mobile/.maestro/smoke-login.yaml" },
  ];
  assert.equal(fileKind(files[0].filename), "tests");
  assert.equal(fileKind(files[1].filename), "tests");
  assert.equal(classifyCommitFiles(files), "tests_docs");
  assert.equal(shouldNotifyCommitPurpose(supportOnlyPurpose(files, classifyCommitFiles(files))), false);
  assert.equal(classifyCommitFiles([...files, { filename: "apps/mobile/src/login.tsx" }]), "mixed");
});

test("developer validation scripts and guidance do not become product changes", () => {
  const bgu = [
    { filename: "scripts/local-regression/bgu-83-video.cjs" },
    { filename: "scripts/local-regression/bgu-83-pilot.test.cjs" },
    { filename: "scripts/verify.mjs" },
    { filename: "docs/development/validation.md" },
  ];
  const workflow = [
    { filename: "AGENTS.md" },
    { filename: "scripts/check-task-overlap.mjs" },
    { filename: "scripts/pre-push.mjs" },
    { filename: "skills/finish-task/SKILL.md" },
  ];
  const qma = [
    { filename: ".husky/pre-push" },
    { filename: ".husky/test-pre-push.sh" },
    { filename: "CLAUDE.md" },
    { filename: "docs/decisions.md" },
  ];
  const qmaCi = [
    { filename: ".github/CI.md" },
    { filename: ".github/scripts/local-ci.mjs" },
    { filename: ".husky/pre-push" },
    { filename: "CLAUDE.md" },
  ];
  for (const files of [bgu, workflow, qma, qmaCi]) {
    assert.equal(classifyCommitFiles(files), "tests_docs");
    assert.equal(shouldNotifyCommitPurpose(supportOnlyPurpose(files, classifyCommitFiles(files))), false);
  }
  assert.equal(classifyCommitFiles([...bgu, { filename: "apps/mobile/src/login.tsx" }]), "mixed");
});

test("a code comment correction is not a product change", () => {
  const comment = { filename: "apps/mobile/src/pages/journey/model/work.ts", status: "modified", patch: "@@ -29,7 +29,7 @@\n-/** The server sorts codes as text. */\n+/** The server now orders lessons by number. */\n const place = () => lessonNumber()" };
  assert.equal(isCommentOnlyCommit([comment]), true);
  assert.equal(isCommentOnlyCommit([comment, { filename: "README.md", status: "modified" }]), true);
  assert.equal(isCommentOnlyCommit([{ ...comment, patch: "-const place = 1\n+const place = 2" }]), false);
  assert.equal(isCommentOnlyCommit([{ ...comment, patch: undefined }]), false);
  assert.equal(isCommentOnlyCommit([{ ...comment, status: "added" }]), false);
});
import { commitPurposeLabel, isGroundedCommitAnalysis, isGroundedSupportSummary, normalizeCommitDeliveryPurpose, normalizeFixPurpose, normalizeInfrastructurePurpose, normalizeQaPurpose, parseCommitPurpose, shouldNotifyCommitPurpose, supportOnlyPurpose } from "../dist/commit-purpose.js";

test("notifies only verified code changes while keeping support and unknown analyses in history", () => {
  for (const purpose of ["feature", "fix", "refactor", "performance", "maintenance"]) {
    assert.equal(shouldNotifyCommitPurpose(purpose), true, purpose);
  }
  for (const purpose of ["tests", "docs", "tests_docs", "unknown"]) {
    assert.equal(shouldNotifyCommitPurpose(purpose), false, purpose);
  }
});

test("keeps corrections to existing mobile behavior out of feature and refactor", () => {
  const examples = [
    ["fix(mobile): use a placeholder for optional share notes", "refactor", "Поле заметки теперь использует подсказку вместо начального значения.", "-  const [shareMessage, setShareMessage] = useState(noteHint);\n+  const [shareMessage, setShareMessage] = useState('');\n+  placeholder={noteHint}"],
    ["fix(mobile): extend match portrait behind the status bar", "refactor", "Изменен фон финального экрана и добавлен градиент под статус-бар.", "-reserveStatusBar\n+<LinearGradient style={styles.matchStatusScrim} />"],
    ["fix(mobile): inflect ready device counts", "feature", "Добавлено склонение названия готовых устройств по количеству.", "-<Text>{t('devicesReady')}</Text>\n+<Text>{guideDevicesReady(count, locale)}</Text>"],
    ["fix(mobile): show loading state for figure backdrops", "feature", "Добавлено отображение состояния загрузки для фоновых изображений.", "-<MediaImage source={source} />\n+<FramedMediaImage source={source} />"],
  ];
  for (const [message, purpose, summary, patch] of examples) {
    assert.equal(normalizeFixPurpose({ purpose, summary }, message, [{ filename: "apps/mobile/app/screen.tsx", patch }]).purpose, "fix");
  }
  const candidate = { purpose: "feature", summary: "Добавлена новая страница для просмотра курса." };
  assert.deepEqual(normalizeFixPurpose(candidate, "fix: add course page", [{ filename: "apps/frontend/src/page.tsx", patch: "+<CoursePage />" }]), candidate);
  assert.deepEqual(normalizeFixPurpose(candidate, "feat: add course page", [{ filename: "apps/frontend/src/page.tsx", patch: "-old\n+new" }]), candidate);
  const internalRefactor = { purpose: "refactor", summary: "Вынесена функция форматирования меток без изменения поведения." };
  assert.deepEqual(normalizeFixPurpose(internalRefactor, "fix: extract formatter", [{ filename: "src/labels.ts", patch: "-const oldLabel = format(value)\n+const label = format(value)" }]), internalRefactor);
});

test("classifies malformed catalog response handling as a fix", () => {
  const files = [{
    filename: "apps/frontend/src/entities/lesson/api/catalog.ts",
    patch: "-return api.get<Course[]>(path)\n+return parseCourses(await api.get<unknown>(path))\n+if (seen.has(id)) throw new InvalidStudentCourseCatalogError()",
  }];
  const analysis = { purpose: "feature", summary: "Добавлена валидация элементов каталога курсов с отклонением некорректного JSON, дубликатов и пустых меток." };
  assert.equal(normalizeFixPurpose(analysis, "[BGU-147] Validate catalog recovery after access denial", files).purpose, "fix");
  assert.equal(normalizeFixPurpose({ purpose: "feature", summary: "Добавлена страница каталога курсов." }, "feat: catalog", files).purpose, "feature");
});

test("classifies ordered commit delivery as a duplicate notification fix", () => {
  const analysis = { purpose: "refactor", summary: "Добавлена функция deliverGitHubCommitMessages для упорядоченной доставки уведомлений о коммитах в порядке их следования в пуше." };
  const files = [{ filename: "src/github-duplicates.ts", patch: "+    for (const item of input.messages) {\n+        await input.send(chatId, item.text);\n+        input.markDelivered(item.sha, chatId, item.mergeTreeSha);" }];
  assert.deepEqual(normalizeCommitDeliveryPurpose(analysis, files), {
    purpose: "fix",
    summary: "Исправлено дублирование уведомлений: коммиты одного пуша теперь отправляются по порядку, до проверки merge-коммита.",
  });
  assert.deepEqual(normalizeCommitDeliveryPurpose(analysis, [{ filename: "src/github-duplicates.ts", patch: "+export function helper() {}" }]), analysis);
  const unrelated = { purpose: "fix", summary: "Исправлена классификация правок существующего поведения." };
  assert.deepEqual(normalizeCommitDeliveryPurpose(unrelated, [{
    filename: "src/commit-purpose.ts",
    patch: "@@ -60,3 +60,4 @@\n+export function normalizeFixPurpose() {}\n export function normalizeCommitDeliveryPurpose() {}",
  }]), unrelated);
});

test("classifies API throttling and private documentation as technical protection", () => {
  for (const summary of [
    "Добавлено ограничение частоты API-запросов и ограничена доступность документации.",
    "Добавлена защита API для ограничения частых запросов и ограничения доступа к документации.",
    "Добавлено ограничение количества запросов к API и защита документации.",
    "Добавлена защита API для ограничения чрезмерных запросов и сокрытия документации.",
  ]) {
    assert.equal(normalizeInfrastructurePurpose({ purpose: "feature", summary }).purpose, "maintenance");
  }
  assert.equal(normalizeInfrastructurePurpose({ purpose: "feature", summary: "Добавлена группировка инцидентов и сводка по тестовым стендам." }).purpose, "feature");
});

test("does not present a push delivery priority adjustment as a new feature", () => {
  assert.equal(normalizeInfrastructurePurpose({ purpose: "feature", summary: "Изменена отправка push-уведомлений о приглашениях с нормального приоритета на высокий." }).purpose, "maintenance");
  assert.equal(normalizeInfrastructurePurpose({ purpose: "feature", summary: "Добавлен текстовый режим сеанса с push-уведомлениями высокого приоритета." }).purpose, "feature");
});

test("keeps isolated synthetic suggestion practice out of product features", () => {
  const files = [
    { filename: "apps/backend/src/student-work/services/suggestion-practice.service.ts", patch: "+saveSyntheticVersion()" },
    { filename: "apps/frontend/src/features/suggestion-practice/index.tsx", patch: "+VITE_SUGGESTION_PRACTICE" },
    { filename: "docs/features/synthetic-suggestions.md", patch: "+In the isolated QA build, sign in with an enrolled student fixture" },
  ];
  assert.deepEqual(normalizeQaPurpose({ purpose: "feature", summary: "Добавлено сохранение правок синтетических предложений на бэкенде и в интерфейсе." }, files), {
    purpose: "maintenance",
    summary: "В изолированном QA-стенде добавлено сохранение правок синтетических предложений на бэкенде и в интерфейсе.",
  });
  assert.equal(normalizeQaPurpose({ purpose: "feature", summary: "Добавлено сохранение правок синтетических предложений." }, files.slice(0, 2)).purpose, "feature");
});

test("rejects a security change mislabeled as refactoring or deletion of stored data", () => {
  const files = [
    { filename: "apps/backend/src/http-errors.module.ts", patch: "+new BadRequestException('Bad Request')" },
    { filename: "docker-compose.dev.yml", patch: "+log_parameter_max_length=0" },
  ];
  assert.equal(isGroundedCommitAnalysis({ purpose: "refactor", summary: "Удалены чувствительные данные из логов и базы данных, а также добавлена валидация идентификаторов." }, files), false);
  assert.equal(isGroundedCommitAnalysis({ purpose: "maintenance", summary: "Удалены чувствительные данные из логов и базы данных." }, files), false);
  assert.equal(isGroundedCommitAnalysis({ purpose: "maintenance", summary: "Ограничена запись чувствительных данных в новые журналы и добавлена проверка идентификаторов." }, files), true);
  assert.equal(isGroundedCommitAnalysis({ purpose: "refactor", summary: "Перестроена внутренняя структура модуля без изменения поведения." }, files), true);
  assert.equal(isGroundedCommitAnalysis({ purpose: "refactor", summary: "Усилена безопасность аутентификации за счёт проверки подписи refresh-токенов." }, files), false);
  assert.equal(isGroundedCommitAnalysis({ purpose: "refactor", summary: "Исчисление базового уровня трафика и учет кешированных ответов в TrafficMeter." }, [{ filename: "apps/backend/src/inbound.ts", patch: "-if (this.noisy)\n+if (this.sourceBurst)" }]), false);
});

test("does not call a commit-analysis correctness fix a new feature", () => {
  const files = [{ filename: "src/commit-purpose.ts", patch: "+export function isGroundedCommitAnalysis() {}" }];
  assert.equal(isGroundedCommitAnalysis({ purpose: "feature", summary: "Добавлена функция проверки обоснованности анализа коммитов и обновлены соответствующие тесты." }, files), false);
  assert.equal(isGroundedCommitAnalysis({ purpose: "fix", summary: "Исправлена проверка типа и описания коммитов." }, files), true);
});
import { generateAuthorInsight } from "../dist/author-insight.js";

test("skips only a verified empty diff, such as a no-change merge", () => {
  assert.equal(isEmptyCommitDiff({ stats: { additions: 0, deletions: 0, total: 0 }, files: [] }), true);
  assert.equal(isEmptyCommitDiff({ files: [] }), false);
  assert.equal(isEmptyCommitDiff({ stats: { additions: 0, deletions: 0, total: 0 } }), false);
  assert.equal(isEmptyCommitDiff({ stats: { additions: 1, deletions: 0, total: 1 }, files: [{ filename: "src/main.ts" }] }), false);
});

test("classifies test and documentation only commits without relying on the message", () => {
  assert.equal(classifyCommitFiles([{ filename: "src/reviews/__tests__/sync.spec.ts" }, { filename: "docs/review.md" }]), "tests_docs");
  assert.equal(classifyCommitFiles([{ filename: "src/reviews/sync.ts" }, { filename: "src/reviews/sync.test.ts" }]), "mixed");
  assert.equal(classifyCommitFiles([
    { filename: "apps/backend/src/student-work/services/peer-review.service.ts" },
    { filename: "apps/backend/test/staff-courses.e2e-spec.ts" },
    { filename: "apps/frontend/src/pages/student-portfolio/synthetic-inbox.tsx" },
  ]), "mixed");
  assert.equal(classifyCommitFiles([{ filename: "src/reviews/sync.ts" }]), "code");
  assert.equal(classifyCommitFiles([{ filename: "src/reviews/sync.test.ts" }], false), "unknown");
  assert.equal(classifyCommitFiles([]), "unknown");
});

test("names the actual changed file types", () => {
  const examples = [
    [["apps/mobile/src/training/training-screen.tsx", "docs/TRAINING_MODE.md"], "Код и документация"],
    [["src/main.ts", "src/main.test.ts"], "Код и тесты"],
    [["src/main.ts", "src/main.test.ts", "README.md"], "Код, тесты и документация"],
    [["src/main.test.ts"], "Только тесты"],
    [["README.md"], "Только документация"],
    [["src/main.test.ts", "README.md"], "Только тесты и документация"],
  ];
  for (const [paths, expected] of examples) {
    const files = paths.map((filename) => ({ filename }));
    assert.equal(commitKindLabel(classifyCommitFiles(files), files), expected);
  }
});

test("reports a change purpose instead of treating code and docs as a purpose", () => {
  const codeAndDocs = [{ filename: "apps/mobile/src/training/training-screen.tsx" }, { filename: "docs/TRAINING_MODE.md" }];
  assert.equal(supportOnlyPurpose(codeAndDocs, classifyCommitFiles(codeAndDocs)), undefined);
  assert.equal(commitPurposeLabel("feature"), "Новая возможность");
  assert.equal(commitPurposeLabel("fix"), "Исправление ошибки");
  assert.equal(commitPurposeLabel("refactor"), "Рефакторинг");
  assert.equal(commitPurposeLabel("unknown"), "Не удалось определить");
  assert.equal(parseCommitPurpose("feature"), "feature");
  assert.equal(parseCommitPurpose("tests"), undefined);
  assert.equal(parseCommitPurpose("код"), undefined);
});

test("distinguishes test-only and documentation-only changes without AI", () => {
  for (const [paths, expected] of [
    [["src/main.test.ts"], "tests"],
    [["README.md"], "docs"],
    [["src/main.test.ts", "README.md"], "tests_docs"],
  ]) {
    const files = paths.map((filename) => ({ filename }));
    assert.equal(supportOnlyPurpose(files, classifyCommitFiles(files)), expected);
  }
});

test("support-only analysis can use diff while keeping the support scope explicit", () => {
  const files = [
    { filename: "frontend/src/pages/student/__tests__/HarborPageLeagueOn.test.tsx", patch: "@@ -0,0 +1 @@\n+test('league flag', () => {})" },
    { filename: "docs/development/qa.md", patch: "@@ -1 +1 @@\n-old\n+new" },
  ];
  assert.match(formatSupportDiff(files), /HarborPageLeagueOn\.test\.tsx/);
  assert.match(formatSupportDiff(files), /docs\/development\/qa\.md/);
  assert.equal(hasUnavailableSupportDiff(files), false);
  assert.equal(hasUnavailableSupportDiff([...files, { filename: "docs/features/images/student-guide.png" }]), false);
  assert.equal(hasUnavailableSupportDiff([...files, { filename: "docs/features/student-catalog.md" }]), true);
  assert.equal(isGroundedSupportSummary("В тестах проверена работа флага лиги на экране гавани.", "tests"), true);
  assert.equal(isGroundedSupportSummary("Добавлена новая возможность лиги.", "tests"), false);
  assert.equal(isGroundedSupportSummary("В тестах и документации уточнён сценарий входа в DEV.", "tests_docs"), true);
});

test("treats QA load scripts and verification runner as supporting work", () => {
  const files = [
    "scripts/qa/bgu-131-load.cjs",
    "scripts/qa/bgu-131-load.test.cjs",
    "scripts/qa/bgu-131-local.sh",
    "scripts/verify.mjs",
    "docs/development/reports/bgu-131-local-load.md",
  ].map((filename) => ({ filename }));
  assert.equal(classifyCommitFiles(files), "tests_docs");
  assert.equal(supportOnlyPurpose(files, classifyCommitFiles(files)), "tests_docs");
  assert.equal(commitPurposeLabel(supportOnlyPurpose(files, classifyCommitFiles(files))), "Только тесты и документация");
});

test("treats a dedicated Playwright QA config as supporting work", () => {
  const files = [
    "apps/frontend/playwright.bgu-107.config.ts",
    "apps/frontend/qa/bgu-107.spec.ts",
    "docs/development/reports/bgu-107-rehearsal.md",
    "scripts/qa/bgu-107-local.sh",
  ].map((filename) => ({ filename }));
  assert.equal(classifyCommitFiles(files), "tests_docs");
  assert.equal(supportOnlyPurpose(files, classifyCommitFiles(files)), "tests_docs");
  assert.equal(classifyCommitFiles([{ filename: "apps/frontend/vite.config.ts" }, ...files]), "mixed");
});

test("large test patches do not hide a smaller product change from purpose analysis", () => {
  const files = [
    { filename: "apps/backend/test/reviews.e2e-spec.ts", patch: "+".repeat(85_000) },
    { filename: "docs/reviews.md", patch: "+".repeat(2_000) },
    { filename: "apps/backend/src/reviews/service.ts", patch: "+addClarification()" },
  ];
  assert.equal(formatCodeDiff(files), "Файл: apps/backend/src/reviews/service.ts\n+addClarification()");
  assert.ok(formatCodeDiff(files).length < 80_000);
  assert.equal(formatCodeDiff([{ filename: "src/large.ts", patch: "+".repeat(81_000) }]).length, 80_000);
});

test("large code diff keeps every changed line when context alone exceeds the limit", () => {
  const context = Array.from({ length: 1500 }, (_, index) => ` ${index.toString().padStart(4, "0")}: unchanged context that helps locate the edited section`).join("\n");
  const files = [
    { filename: "src/first.ts", patch: `@@ -1,2 +1,2 @@\n${context}\n-old behavior\n+new behavior` },
    { filename: "src/last.ts", patch: "@@ -1 +1 @@\n-old ending\n+new ending" },
  ];
  const result = formatCodeDiff(files);
  assert.ok(result.length < 80_000);
  assert.match(result, /Файл: src\/first\.ts/);
  assert.match(result, /\+new behavior/);
  assert.match(result, /Файл: src\/last\.ts/);
  assert.match(result, /\+new ending/);
});

test("binary artwork does not hide readable product changes", () => {
  const files = [
    { filename: "frontend/src/widgets/opponent-reel/ui/OpponentReel.tsx", patch: "+export function OpponentReel() {}" },
    { filename: "frontend/src/widgets/opponent-reel/assets/harbor/wheel.webp" },
    { filename: "frontend/src/widgets/opponent-reel/assets/sfx/chime.mp3" },
  ];
  assert.equal(hasUnavailableCodeDiff(files), false);
  assert.equal(hasUnavailableCodeDiff([...files, { filename: "frontend/src/widgets/opponent-reel/engine/scene.ts" }]), true);
  assert.equal(hasUnavailableCodeDiff(files.slice(1)), true);
  assert.match(formatCodeDiff(files), /OpponentReel\.tsx/);
});

test("QA runtime changes remain visible to the summary without treating QA tests as product code", () => {
  const files = [
    { filename: "apps/backend/.env.example", patch: "+QA_PUBLIC_DEMO=false" },
    { filename: "apps/backend/qa/fixtures.cjs", patch: "@@ -1 +1 @@\n-  http.use(requireOperator);\n+  if (publicDemo) http.get('/qa/media/lesson2-demo.mp4', serveFilm);" },
    { filename: "apps/backend/qa/fixtures.test.cjs", patch: "+public demo test" },
    { filename: "docs/development/lesson-2-qa.md", patch: "+public role picker" },
  ];
  assert.equal(classifyCommitFiles(files), "mixed");
  assert.equal(formatCodeDiff(files), "Файл: apps/backend/.env.example\n+QA_PUBLIC_DEMO=false");
  assert.match(formatQaRuntimeDiff(files), /publicDemo.*serveFilm/);
  assert.doesNotMatch(formatQaRuntimeDiff(files), /public demo test/);
});

test("uses a complete webhook file list when the private GitHub diff is unavailable", () => {
  const files = filesFromWebhook({ added: [], modified: ["backend/src/auth/sign-in-email.ts", "backend/src/auth/email-otp.service.spec.ts"], removed: ["docs/status.md"] });
  assert.equal(classifyCommitFiles(files, Boolean(files)), "mixed");
  assert.match(summarizeUnverifiedDiff(files), /sign-in-email\.ts/);
  assert.match(summarizeUnverifiedDiff(files), /содержание изменений не проверено/);
  assert.equal(filesFromWebhook({ modified: ["src/main.ts"] }), undefined);
  assert.equal(classifyCommitFiles(filesFromWebhook({ modified: ["src/main.ts"] })), "unknown");
});

test("author insight does not turn test-only changes into completed tasks", async () => {
  const activity = {
    activeDays: 1, repositoryCount: 1, days: [], repositories: [],
    recent: [{ sha: "a".repeat(40), summary: "Изменены только тесты или документация. Изменений кода приложения в этом коммите нет." }],
  };
  const result = await generateAuthorInsight("Alice", activity, "unused", "unused");
  assert.match(result.summary, /нельзя подтвердить выполнение продуктовых задач/);
  assert.deepEqual(result.evidence, []);
});

test("author insight excludes the new support-only summaries", async () => {
  for (const summary of ["Только тесты. Изменений кода приложения в этом коммите нет.", "Только документация. Изменений кода приложения в этом коммите нет.", "Только тесты и документация. Изменений кода приложения в этом коммите нет."]) {
    const activity = { activeDays: 1, repositoryCount: 1, days: [], repositories: [], recent: [{ sha: "a".repeat(40), summary }] };
    const result = await generateAuthorInsight("Alice", activity, "unused", "unused");
    assert.deepEqual(result.evidence, []);
  }
  const activity = { activeDays: 1, repositoryCount: 1, days: [], repositories: [], recent: [{ sha: "a".repeat(40), purpose: "tests", summary: "В тестах проверена работа флага лиги на экране гавани." }] };
  const result = await generateAuthorInsight("Alice", activity, "unused", "unused");
  assert.deepEqual(result.evidence, []);
});

test("rejects an invented environment for a first-task validator change with tests and documentation", () => {
  const files = [
    { filename: "apps/api/.env.example", patch: "+OPENAI_FIRST_TASK_VALIDATOR_MODEL=gpt-6.3-astra" },
    { filename: "apps/api/src/assistant/assistant-chat-response.service.ts", patch: "+const reasoningEffort = 'low';" },
    { filename: "apps/api/src/assistant/assistant-first-task-bounded.spec.ts", patch: "+expect(model).toBe('gpt-6.3-astra');" },
    { filename: "docs/FIRST_TASK_RELIABILITY.md", patch: "+The reviewer uses low reasoning." },
  ];
  const summary = "Добавлена поддержка модели gpt-6.3-astra для валидации первой задачи";
  const grounded = (suffix, extra = []) => isGroundedCommitAnalysis({ purpose: "maintenance", summary: summary + suffix + "." }, [...files, ...extra]);
  assert.equal(grounded(""), true);
  for (const suffix of [" на QA-стенде", " в QA‑сборке", " для QA", " на тестовом стенде", " в тестовом окружении", " на GeoStand"]) {
    assert.equal(grounded(suffix), false, suffix);
  }
  assert.equal(grounded(" на QA-стенде", [
    { filename: "scripts/qa/check.cjs", patch: "+runChecks()" },
    { filename: "docs/qa.md", patch: "+Deploy to QA" },
    { filename: "src/config.ts", patch: " if (env === 'qa')\n+  validate();" },
  ]), false);
  assert.equal(isGroundedSupportSummary("В тестах проверена валидация на QA-стенде.", "tests"), false);
  assert.equal(isGroundedSupportSummary("В тестах проверена валидация задания.", "tests"), true);
  assert.equal(isGroundedSupportSummary("QA-проверки и документация уточняют условия входа.", "tests_docs"), true);
  assert.equal(grounded(" на QA-стенде", [{ filename: ".env.qa.example", patch: "+DEMO=true" }]), false);
  assert.equal(formatQaRuntimeDiff([{ filename: "scripts/qa/check.cjs", patch: "+runChecks()" }]), "");
});

test("retains verified QA runtime changes and isolated practice without treating tests as deployments", () => {
  const analysis = { purpose: "maintenance", summary: "На QA-стенде изменена выдача демонстрационных материалов." };
  assert.equal(isGroundedCommitAnalysis(analysis, [{ filename: "apps/backend/qa/fixtures.cjs", patch: "+serveFilm();" }]), true);
  assert.equal(isGroundedCommitAnalysis(analysis, [{ filename: "apps/backend/qa/fixtures.test.cjs", patch: "+test('demo');" }]), false);
  assert.equal(isGroundedCommitAnalysis(analysis, [{ filename: "deploy/.env.qa", patch: "+DEMO=true" }]), true);
  const practice = [
    { filename: "src/suggestion-practice.ts", patch: "+saveSyntheticVersion()" },
    { filename: "docs/features/synthetic-suggestions.md", patch: "+In the isolated QA build, sign in" },
  ];
  assert.equal(isGroundedCommitAnalysis(analysis, practice), true);
  assert.equal(isGroundedCommitAnalysis(analysis, [practice[0], { ...practice[1], patch: "-In the isolated QA build, sign in" }]), false);
});
