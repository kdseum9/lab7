
const fs = require('fs');

const MODEL = 'openai/gpt-4o-mini';

const MAX_LINES = 600;
const MAX_BYTES = 120000;
const MAX_CONTEXT_BYTES = 120000;
const MAX_FILE_BYTES = 30000;

function printResult(message) {
  console.log(`## AI Code Review\n\n${message}`);
}

// ==========================================
// 1. Анализ diff
// ==========================================

function inspectDiff(diff) {
  const files = new Map();
  const numbered = [];

  let file = null;
  let newLine = null;

  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ b/')) {
      file = line.slice(6);

      if (!files.has(file)) {
        files.set(file, new Set());
      }

      continue;
    }

    if (
      line.startsWith('diff --git') ||
      line.startsWith('--- ') ||
      line.startsWith('@@')
    ) {
      if (line.startsWith('@@')) {
        const match = line.match(/\+(\d+)/);
        newLine = match ? Number(match[1]) : null;
      }

      continue;
    }

    if (line.startsWith('\\')) {
      continue;
    }

    if (line.startsWith('+')) {
      if (file && newLine !== null) {
        files.get(file).add(newLine);

        numbered.push(
          `L${newLine} | ${file} | ${line.slice(1)}`
        );

        newLine++;
      }

      continue;
    }

    if (line.startsWith('-')) {
      continue;
    }

    if (line.startsWith(' ')) {
      if (newLine !== null) {
        numbered.push(
          `L${newLine} | ${file} | ${line.slice(1)}`
        );

        newLine++;
      }
    }
  }

  return {
    files,
    numberedDiff: numbered.join('\n')
  };
}

// ==========================================
// 2. Сбор исходного кода проекта
// ==========================================

function findJavaFiles(dir, result = []) {
  if (!fs.existsSync(dir)) {
    return result;
  }

  for (const entry of fs.readdirSync(dir, {
    withFileTypes: true
  })) {
    const fullPath = `${dir}/${entry.name}`;

    if (entry.isDirectory()) {
      if (
        entry.name === 'target' ||
        entry.name === '.git' ||
        entry.name === 'node_modules'
      ) {
        continue;
      }

      findJavaFiles(fullPath, result);
    } else if (
      entry.isFile() &&
      entry.name.endsWith('.java')
    ) {
      result.push(fullPath);
    }
  }

  return result;
}

function buildSourceContext(files) {
  const context = [];
  const includedFiles = new Set();

  let totalBytes = 0;

  const allJavaFiles = findJavaFiles('src');

  // Изменённые файлы имеют приоритет.
  const changedJavaFiles = [...files.keys()]
    .filter(file => file.endsWith('.java'));

  const orderedFiles = [
    ...changedJavaFiles,
    ...allJavaFiles.filter(
      file => !changedJavaFiles.includes(file)
    )
  ];

  for (const file of orderedFiles) {
    if (includedFiles.has(file)) continue;
    if (!fs.existsSync(file)) continue;

    const source = fs.readFileSync(file, 'utf8');
    const sourceBytes = Buffer.byteLength(source);

    if (sourceBytes > MAX_FILE_BYTES) {
      console.log(
        `Пропущен большой файл: ${file} (${sourceBytes} байт)`
      );

      continue;
    }

    if (totalBytes + sourceBytes > MAX_CONTEXT_BYTES) {
      console.log(
        `Превышен лимит контекста, файл пропущен: ${file}`
      );

      continue;
    }

    context.push(
      `=== ИСХОДНЫЙ КОД: ${file} ===\n${source}`
    );

    includedFiles.add(file);
    totalBytes += sourceBytes;
  }

  console.log(
    `Добавлено Java-файлов в контекст: ${includedFiles.size}`
  );

  return context.join('\n\n');
}

// ==========================================
// 3. Проверка и очистка ответа модели
// ==========================================

function parseReview(response, files) {
  let parsed;

  try {
    const cleaned = response
      .replace(/```json/gi, '')
      .replace(/```/g, '')
      .trim();

    parsed = JSON.parse(cleaned);
  } catch (error) {
    console.error(
      'Не удалось разобрать JSON модели:',
      error.message
    );

    return [];
  }

  if (
    !parsed ||
    !Array.isArray(parsed.comments)
  ) {
    return [];
  }

  const result = [];
  const seen = new Set();

  for (const comment of parsed.comments.slice(0, 30)) {
    if (!comment || typeof comment !== 'object') {
      continue;
    }

    const file = comment.file;
    const line = Number(comment.line);
    const severity = comment.severity;
    const message = comment.message;
    const reason = comment.reason;

    if (typeof file !== 'string') continue;
    if (!files.has(file)) continue;
    if (!Number.isInteger(line)) continue;

    // Замечание должно указывать на добавленную строку.
    if (!files.get(file).has(line)) {
      continue;
    }

    if (
      !['error', 'warning', 'info'].includes(severity)
    ) {
      continue;
    }

    if (
      typeof message !== 'string' ||
      !message.trim()
    ) {
      continue;
    }

    if (
      typeof reason !== 'string' ||
      !reason.trim()
    ) {
      continue;
    }

    // Удаляем повторные замечания на одной строке
    // с одинаковым сообщением.
    const duplicateKey = [
      file,
      line,
      message.trim().toLowerCase()
    ].join('|');

    if (seen.has(duplicateKey)) {
      continue;
    }

    seen.add(duplicateKey);

    const item = {
      file,
      line,
      severity,
      message: message.trim(),
      reason: reason.trim()
    };

    if (typeof comment.rule === 'string') {
      item.rule = comment.rule;
    }

    result.push(item);
  }

  return result;
}

// ==========================================
// 4. Форматирование результата
// ==========================================

function formatReview(comments) {
  return {
    comments
  };
}

// ==========================================
// 5. Запрос к модели
// ==========================================

async function getModelAnswer(
  rules,
  numberedDiff,
  sourceContext
) {
  const apiKey = process.env.OPENROUTER_API_KEY;

  if (!apiKey) {
    throw new Error(
      'Не задан OPENROUTER_API_KEY'
    );
  }

  const systemPrompt = `
Ты — опытный Senior Java Developer,
специалист по поиску дефектов и Code Review.

Твоя задача — находить реальные ошибки
в изменениях Pull Request.

Работай строго по инструкции проекта.

ОБЩИЕ ПРАВИЛА:

- Анализируй только изменения PR.
- Не придумывай проблемы.
- Не сообщай о потенциальных проблемах
  без достаточных оснований.
- Не дублируй замечания.
- Не предлагай стилистические улучшения
  вместо поиска дефектов.
- Учитывай фактическую реализацию вызываемых методов.
- Не считай корректный код дефектом.

АЛГОРИТМ АНАЛИЗА:

ЭТАП 1. Анализ изменённых файлов.

Для каждого файла:
- определи его назначение;
- найди изменённые методы;
- изучи добавленные строки;
- определи влияние изменений на поведение программы.

ЭТАП 2. Проверка безопасности и авторизации.

Проверь:
- SQL injection;
- проверку владельца объекта;
- проверку авторизации;
- доверие данным клиента;
- хранение секретов;
- логирование паролей;
- валидацию пользовательского ввода.

ЭТАП 3. Проверка SQL и БД.

Проверь:
- использование PreparedStatement;
- закрытие JDBC-ресурсов;
- обработку результатов SQL-операций;
- согласованность БД и коллекции;
- обработку SQL-исключений;
- корректность транзакций.

ЭТАП 4. Проверка бизнес-логики.

Проверь:
- создание, удаление и обновление объектов;
- корректность идентификаторов;
- обработку некорректного ввода;
- обработку исключений;
- соблюдение контрактов команд;
- проверку входных данных.

ЭТАП 5. Проверка архитектуры.

Проверь:
- разделение ответственности;
- размещение бизнес-логики;
- использование менеджеров и команд;
- соответствие архитектуре проекта.

ЭТАП 6. Проверка связанной логики.

Для каждого вызова метода из изменённого файла:

1. Найди реализацию вызываемого метода
   в предоставленном исходном коде.
2. Проверь, выполняет ли он необходимые проверки.
3. Проверь, не делегирует ли он проверку
   другим методам.
4. Учитывай найденную реализацию при оценке дефекта.

ОБЯЗАТЕЛЬНО:

- Не утверждай, что проверки нет,
  пока не изучил доступную реализацию.
- Если реализация не найдена в контексте,
  не делай категоричных выводов о её поведении.
- Не считай отсутствие проверки в одном методе
  дефектом, если она выполняется в другом.
- Не приписывай методу поведение,
  которое не подтверждается кодом.

ЭТАП 7. Повторный проход.

Повторно проверь изменённые строки
по всем применимым категориям.

ЭТАП 8. Формирование замечаний.

Каждое замечание должно:
- относиться к изменению PR;
- указывать на конкретную добавленную строку;
- описывать реальный дефект;
- объяснять последствия;
- содержать достаточные доказательства.

Если проблема не подтверждается,
не добавляй замечание.

ФОРМАТ ОТВЕТА:

Верни только валидный JSON:

{
  "comments": [
    {
      "file": "путь к файлу",
      "line": 10,
      "severity": "error",
      "rule": "идентификатор правила",
      "message": "краткое описание дефекта",
      "reason": "подробное объяснение"
    }
  ]
}

Допустимые severity:
error, warning, info.

Если дефектов нет:

{
  "comments": []
}
`;

  const response = await fetch(
    'https://openrouter.ai/api/v1/chat/completions',
    {
      method: 'POST',

      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://github.com',
        'X-Title': 'AI Code Review'
      },

      body: JSON.stringify({
        model: MODEL,
        temperature: 0,
        max_tokens: 16000,

        messages: [
          {
            role: 'system',
            content: systemPrompt
          },
          {
            role: 'user',

            content: `
Проведи полное ревью изменений Pull Request.

Выполни все этапы анализа из системной инструкции.

СНАЧАЛА изучи diff, затем используй исходный код
файлов проекта для проверки связанной логики.

ВАЖНО:
- Замечания должны относиться к изменениям PR.
- Исходный код нужен для проверки контекста.
- Изучай реализации вызываемых методов.
- Не сообщай о старых проблемах,
  не связанных с изменениями.
- Не утверждай отсутствие проверки,
  если реализация вызываемого метода доступна.

ИНСТРУКЦИЯ ПРОЕКТА:

${rules}

DIFF:

${numberedDiff}

ИСХОДНЫЙ КОД ФАЙЛОВ ПРОЕКТА:

${sourceContext}

ОБЯЗАТЕЛЬНАЯ ПРОВЕРКА СВЯЗАННОЙ ЛОГИКИ:

1. Найди вызовы методов из изменённых файлов.
2. Найди реализации этих методов в исходном коде.
3. Проверь авторизацию, владельца объекта,
   валидацию и обработку ошибок.
4. Не делай выводов об отсутствии проверки,
   пока не изучил доступную реализацию.
5. Если реализация не найдена в контексте,
   не утверждай, что проверка отсутствует.
6. Все замечания привязывай к добавленным строкам diff.

Верни только JSON.
`
          }
        ]
      })
    }
  );

  if (!response.ok) {
    const errorText = await response.text();

    throw new Error(
      `OpenRouter API error ${response.status}: ${errorText}`
    );
  }

  const data = await response.json();

  const answer = data.choices?.[0]?.message?.content;

  if (!answer) {
    throw new Error(
      'Модель вернула пустой ответ'
    );
  }

  return answer;
}

// ==========================================
// 6. Основной запуск
// ==========================================

async function main() {
  try {
    const diff = fs.readFileSync(
      'diff.txt',
      'utf8'
    );

    const rules = fs.readFileSync(
      '.github/review-instructions.md',
      'utf8'
    );

    const diffBytes = Buffer.byteLength(diff);

    if (diffBytes > MAX_BYTES) {
      throw new Error(
        `Diff слишком большой: ${diffBytes} байт. ` +
        `Лимит: ${MAX_BYTES}`
      );
    }

    const {
      files,
      numberedDiff
    } = inspectDiff(diff);

    if (!numberedDiff.trim()) {
      console.log(
        'В diff нет добавленных строк для анализа.'
      );

      fs.writeFileSync(
        'review-result.json',
        JSON.stringify(
          { comments: [] },
          null,
          2
        )
      );

      return;
    }

    const lineCount = numberedDiff.split('\n').length;

    if (lineCount > MAX_LINES) {
      throw new Error(
        `Слишком много строк для анализа: ${lineCount}. ` +
        `Лимит: ${MAX_LINES}`
      );
    }

    // Собираем исходный код проекта.
    const sourceContext = buildSourceContext(files);

    console.log('Файлов в diff:', files.size);
    console.log('Строк для анализа:', lineCount);

    console.log(
      'Размер исходного контекста:',
      Buffer.byteLength(sourceContext),
      'байт'
    );

    // Отправляем diff и исходный код модели.
    const answer = await getModelAnswer(
      rules,
      numberedDiff,
      sourceContext
    );

    // Проверяем ответ модели.
    const comments = parseReview(
      answer,
      files
    );

    const result = formatReview(comments);

    fs.writeFileSync(
      'review-result.json',
      JSON.stringify(result, null, 2)
    );

    printResult(
      comments.length
        ? JSON.stringify(comments, null, 2)
        : 'Замечаний не найдено.'
    );

  } catch (error) {
    console.error(
      'Ошибка AI Code Review:',
      error.message
    );

    process.exitCode = 1;
  }
}

main();
