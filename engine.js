/* ============================================================
 * engine.js — браузерный движок Clipper Studio
 * ------------------------------------------------------------
 * Назначение:
 *   Полностью клиентский движок нарезки видео. Подменяет
 *   серверные запросы (/api/*) и выполняет всю обработку
 *   локально в браузере — сервер не нужен.
 *
 * Что делает:
 *   1. Принимает видеофайл или ссылку YouTube
 *   2. Скачивает YouTube-ролик через публичные Piped-сервисы
 *   3. Декодирует звук и распознаёт речь (Whisper / transformers.js)
 *   4. Подбирает лучшие моменты (рекурсивный поиск)
 *   5. Рендерит вертикальный клип 720x1280 через canvas + MediaRecorder
 *   6. Накладывает субтитры, вставляет рекламу с хромакеем
 *   7. Отдаёт готовые клипы и ZIP-архив
 *
 * Архитектура:
 *   IIFE (Immediately Invoked Function Expression) — весь код
 *   изолирован в замыкании, наружу торчит только window.ENG.
 *   Это защищает от конфликтов имён с другими скриптами.
 * ============================================================ */
(() => {
  'use strict'; // строгий режим: запрещает неявные глобальные переменные

  /* ============================================================
   * СЕКЦИЯ 1. КОНСТАНТЫ
   * ============================================================ */

  /** Ширина вертикального клипа (9:16). */
  const VIDEO_WIDTH = 720;

  /** Высота вертикального клипа (9:16). */
  const VIDEO_HEIGHT = 1280;

  /**
   * Палитра цветов субтитров.
   * Ключи совпадают со значениями radio-кнопок в index.html.
   */
  const SUBTITLE_COLORS = {
    white:  '#FFFFFF', // белый — классика
    yellow: '#FFE500', // жёлтый — TikTok-стиль
    pink:   '#FF5C7C', // розовый — Reels
    cyan:   '#54E5D8', // бирюзовый — YouTube Shorts
  };

  /** Список стоп-слов: не попадают в хэштеги (слишком частые). */
  const STOP_WORDS = new Set(
    'этого этот этой этом очень просто когда потом который которая которые чтобы только можно будет если тоже'
      .split(' ')
  );

  /**
   * Публичные Piped-сервисы для скачивания YouTube.
   * Перебираются по очереди, пока один не ответит.
   * Можно переопределить через localStorage.ytApi.
   */
  const PIPED_INSTANCES = [
    'https://pipedapi.kavin.rocks',
    'https://pipedapi.leptons.xyz',
    'https://pipedapi.nosebs.ru',
    'https://api.piped.private.coffee',
    'https://piped-api.privacy.com.de',
  ];

  /* ============================================================
   * СЕКЦИЯ 2. СОСТОЯНИЕ ПРИЛОЖЕНИЯ
   * ============================================================ */

  /** Публичное API движка, доступное из index.html. */
  const ENGINE = (window.ENG = {});

  /** Загруженная пользователем реклама: { id: { name, url } }. */
  const ads = {};

  /** Исходные видеофайлы: { source: { file, url, name, key } }. */
  const files = {};

  /** Готовые клипы: { "recordId/clip_N.ext": objectURL }. */
  const blobs = {};

  /** Метаданные клипов: { "recordId:N": { start, end, score, ... } }. */
  const infos = {};

  /** История обработок (новые сверху). */
  const history = [];

  /** Очередь задач, ожидающих выполнения. */
  const queue = [];

  /** Текущая выполняемая задача (или null). */
  let currentJob = null;

  /** Флаг отмены текущей задачи. */
  let cancelFlag = false;

  /** Флаг «идёт обработка очереди» — защита от повторного запуска. */
  let isBusy = false;

  /* ============================================================
   * СЕКЦИЯ 3. УТИЛИТЫ
   * ============================================================ */

  /**
   * Сформировать JSON-ответ в формате, который ждёт index.html.
   * @param {object} data — тело ответа
   * @param {number} code — HTTP-статус (по умолчанию 200)
   * @returns {Response}
   */
  const jsonResponse = (data, code = 200) =>
    new Response(JSON.stringify(data), {
      status: code,
      headers: { 'Content-Type': 'application/json' },
    });

  /**
   * Сгенерировать короткий уникальный идентификатор.
   * 12 hex-символов — достаточно для локальных записей.
   * @returns {string}
   */
  const uid = () =>
    Math.random().toString(16).slice(2, 14).padEnd(12, '0');

  /**
   * Прочитать список уже использованных таймкодов проекта.
   * Нужно, чтобы при повторной нарезке не брать те же моменты.
   * @param {string} key — ключ проекта (yt_ID или hash файла)
   * @returns {Array<[number, number]>} массив пар [start, end]
   */
  const getUsed = (key) => {
    try {
      return JSON.parse(localStorage.getItem('used:' + key) || '[]');
    } catch {
      return []; // повреждённые данные — считаем, что ничего не использовано
    }
  };

  /**
   * Сохранить использованные таймкоды проекта в localStorage.
   * @param {string} key
   * @param {Array<[number, number]>} list
   */
  const setUsed = (key, list) => {
    try {
      localStorage.setItem('used:' + key, JSON.stringify(list));
    } catch {
      // переполнение localStorage — молча игнорируем,
      // нарезка продолжит работать, просто не запомнит моменты
    }
  };

  /**
   * Обновить статус текущей задачи (прогресс + текст).
   * @param {string} status — человекочитаемый статус
   * @param {number|null} progress — процент (0–100) или null
   * @param {string} detail — подробности для UI
   */
  const setStatus = (status, progress = null, detail = '') => {
    if (!currentJob) return; // нет активной задачи — нечего обновлять
    currentJob.status = status;
    if (progress !== null) currentJob.progress = Math.round(progress);
    currentJob.detail = detail;
  };

  /* ============================================================
   * СЕКЦИЯ 4. ПУБЛИЧНОЕ API (используется index.html)
   * ============================================================ */

  /**
   * Список загруженной рекламы для выпадающего списка.
   * @returns {Array<{id: string, name: string}>}
   */
  ENGINE.ads = () =>
    Object.entries(ads).map(([id, a]) => ({ id, name: a.name }));

  /**
   * Добавить свою рекламу из файла.
   * @param {File} file — видеофайл рекламы
   * @returns {string} id добавленной рекламы
   */
  ENGINE.addAd = (file) => {
    const id = 'ad' + uid().slice(0, 6); // префикс "ad" для читаемости
    ads[id] = {
      name: file.name.replace(/\.[^.]+$/, ''), // имя без расширения
      url: URL.createObjectURL(file),           // objectURL для <video>
    };
    return id;
  };

  /**
   * Получить URL готового клипа.
   * @param {string} id — id записи истории
   * @param {string} name — имя файла клипа
   * @returns {string} objectURL или пустая строка
   */
  ENGINE.media = (id, name) => blobs[id + '/' + name] || '';

  /**
   * Получить URL исходного видео записи (для редактора клипов).
   * @param {string} id — id записи истории
   * @returns {string}
   */
  ENGINE.source = (id) => {
    const rec = history.find((x) => x.id === id);
    return rec && files[rec.source] ? files[rec.source].url : '';
  };

  /**
   * Получить URL загруженного файла по пути /upload-preview/...
   * @param {string} src
   * @returns {string}
   */
  ENGINE.url = (src) =>
    files['uploads/' + decodeURIComponent(src.split('/').pop())]?.url || '';

  /* ============================================================
   * СЕКЦИЯ 5. ПОДМЕНА FETCH ДЛЯ /api/*
   * ------------------------------------------------------------
   * index.html думает, что общается с сервером. На самом деле
   * все запросы перехватываются здесь и обрабатываются локально.
   * ============================================================ */

  /** Сохраняем настоящий fetch — он нужен для внешних запросов (Piped, CDN). */
  const realFetch = window.fetch.bind(window);

  /**
   * Перехватчик fetch: если путь начинается с /api/ — обрабатываем
   * локально, иначе — передаём настоящему fetch.
   */
  window.fetch = async (input, options = {}) => {
    const url = String(input);

    // Не наш запрос — пропускаем дальше (Piped, HuggingFace и т.д.)
    if (!url.startsWith('/api/')) return realFetch(input, options);

    const parsed = new URL(url, location.href);
    const path = parsed.pathname;
    const query = parsed.searchParams;

    // --- Роутинг по пути ---
    if (path === '/api/status')  return handleStatus();
    if (path === '/api/audio')   return jsonResponse({ langs: [] }); // дорожки определяет браузер
    if (path === '/api/cancel')  { cancelFlag = true; return jsonResponse({ ok: true }); }
    if (path === '/api/clip')    return handleClip(query);
    if (path === '/api/upload')  return handleUpload(options);

    // Всё остальное — POST с JSON-телом
    const body = JSON.parse(options.body || '{}');
    if (path === '/api/start')    return handleStart(body);
    if (path === '/api/rerender') return handleRerender(body);

    return jsonResponse({ error: 'Недоступно' }, 404);
  };

  /* ---------- Обработчики API ---------- */

  /**
   * GET /api/status — текущее состояние очереди и истории.
   */
  function handleStatus() {
    return jsonResponse({
      running: !!currentJob,             // идёт ли сейчас обработка
      current: currentJob,               // текущая задача или null
      queue,                             // ожидающие задачи
      history: history.slice(0, 50),     // последние 50 записей
    });
  }

  /**
   * GET /api/clip — метаданные клипа для редактора.
   * @param {URLSearchParams} query — ?id=...&n=...
   */
  function handleClip(query) {
    const info = infos[query.get('id') + ':' + query.get('n')];
    return info
      ? jsonResponse(info)
      : jsonResponse({ error: 'Нет данных клипа.' }, 404);
  }

  /**
   * POST /api/upload — приём видеофайла из формы.
   * @param {RequestInit} options — headers + body (файл)
   */
  function handleUpload(options) {
    const name = decodeURIComponent(options.headers?.['X-Filename'] || 'video.mp4');

    // Проверка расширения — только видео
    if (!/\.(mp4|mov|mkv|webm|m4v)$/i.test(name)) {
      return jsonResponse({ error: 'Поддерживаются MP4, MOV, MKV и WEBM.' }, 400);
    }

    // Уникальный путь: uploads/<uid>_<безопасное_имя>
    const source = 'uploads/' + uid() + '_' + name.replace(/[^\w.-]+/g, '_');

    files[source] = {
      file: options.body,
      url: URL.createObjectURL(options.body), // для предпросмотра
      name,
      // ключ проекта = имя + размер: одинаковый файл даст одинаковый ключ
      key: (name + '_' + options.body.size).replace(/[^\w]/g, '_'),
    };

    return jsonResponse({ ok: true, source, name });
  }

  /**
   * POST /api/start — поставить задачу нарезки в очередь.
   * @param {object} config — настройки из формы
   */
  function handleStart(config) {
    let fileRef, projectKey;
    const isUrl = /^https?:/.test(config.source || '');

    if (isUrl) {
      // Ссылка YouTube
      const youtubeId = extractYoutubeId(config.source);
      if (!youtubeId) {
        return jsonResponse({ error: 'Нужна ссылка на ролик YouTube.' }, 400);
      }
      projectKey = 'yt_' + youtubeId;
    } else {
      // Локальный файл
      fileRef = files[config.source];
      if (!fileRef) {
        return jsonResponse({ error: 'Файл не загружен в эту сессию.' }, 400);
      }
      projectKey = fileRef.key;
    }

    // Защита от дубликата: это видео уже в очереди или обрабатывается
    const duplicate = [currentJob, ...queue]
      .some((job) => job && job.key === projectKey);
    if (duplicate) {
      return jsonResponse(
        { error: 'Это видео уже в очереди или обрабатывается.' },
        409
      );
    }

    // Если проект уже обрабатывался — берём только новые моменты
    const prevRecord = history.find((x) => x.project === projectKey);

    queue.push({
      id: uid(),
      key: projectKey,
      title: config.title || fileRef?.name || config.source,
      source: config.source,
      cfg: config,
      status: 'В очереди',
      progress: 0,
      kind: 'cut', // тип задачи: полная нарезка
      hid: prevRecord?.id,
      detail: prevRecord
        ? `Ролик уже обрабатывался (${prevRecord.clips.length} клипов) — беру только новые моменты.`
        : 'Ожидает запуска',
    });

    pumpQueue(); // запустить обработчик, если он не занят
    return jsonResponse({ ok: true });
  }

  /**
   * POST /api/rerender — пересобрать один клип после правок.
   * @param {object} data — { id, n, start, end, chunks? }
   */
  function handleRerender(data) {
    const record = history.find((x) => x.id === data.id);
    if (!record) return jsonResponse({ error: 'Клип не найден.' }, 400);

    // Минимальная длина клипа — 3 секунды
    if (data.end - data.start < 3) {
      return jsonResponse({ error: 'Клип должен быть не короче 3 секунд.' }, 400);
    }

    queue.push({
      id: uid(),
      key: record.project + '_r' + data.n, // уникальный ключ пересборки
      title: record.title,
      source: record.source,
      cfg: record.settings,
      kind: 're', // тип задачи: пересборка
      d: data,
      status: 'В очереди',
      progress: 0,
      detail: 'Ожидает запуска',
    });

    pumpQueue();
    return jsonResponse({ ok: true });
  }

  /* ============================================================
   * СЕКЦИЯ 6. ОЧЕРЕДЬ ЗАДАЧ
   * ============================================================ */

  /**
   * Запустить обработку очереди, если она ещё не идёт.
   * Работает последовательно: одна задача за раз.
   * Рекурсии нет — обычный while, потому что очередь линейная.
   */
  async function pumpQueue() {
    if (isBusy) return; // уже обрабатываем — второй раз не заходим
    isBusy = true;

    while (queue.length) {
      const job = queue.shift(); // взять первую задачу
      currentJob = job;
      cancelFlag = false;

      try {
        // Разные типы задач — разные обработчики
        await (job.kind === 're' ? runRerender(job) : runCut(job));
      } catch (err) {
        handleJobError(job, err);
      }

      currentJob = null;
    }

    isBusy = false;
  }

  /**
   * Обработать ошибку задачи: записать в историю, показать статус.
   * @param {object} job
   * @param {Error} err
   */
  function handleJobError(job, err) {
    // Для полной нарезки фиксируем ошибку в истории
    if (job.kind === 'cut') {
      const exists = history.find((x) => x.project === job.key);
      if (!exists) {
        history.unshift({
          id: job.id,
          title: job.title,
          source: job.source,
          project: job.key,
          status: cancelFlag ? 'cancelled' : 'error',
          clips: [],
          created: new Date().toLocaleString('ru'),
          settings: job.cfg,
          error: err.message,
        });
      }
    }

    setStatus(cancelFlag ? 'Отменено' : 'Ошибка', 0, err.message);

    // Пауза, чтобы пользователь успел увидеть сообщение
    return new Promise((resolve) => setTimeout(resolve, 2500));
  }

  /* ============================================================
   * СЕКЦИЯ 7. СКАЧИВАНИЕ YOUTUBE
   * ============================================================ */

  /**
   * Извлечь 11-символьный ID ролика из ссылки YouTube.
   * Поддерживает youtube.com/watch?v=, youtu.be/, /shorts/.
   * @param {string} url
   * @returns {string|null}
   */
  function extractYoutubeId(url) {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname;

      // youtu.be/ID
      if (host.includes('youtu.be')) {
        return parsed.pathname.slice(1, 12) || null;
      }

      // youtube.com/watch?v=ID или /shorts/ID
      if (host.includes('youtube.com')) {
        const id =
          parsed.searchParams.get('v') ||
          parsed.pathname.split('/').filter(Boolean).pop();
        return /^[\w-]{11}$/.test(id || '') ? id : null; // ID всегда 11 символов
      }
    } catch {
      // невалидный URL
    }
    return null;
  }

  /**
   * fetch с таймаутом — чтобы не висеть на мёртвом Piped-сервисе.
   * @param {string} url
   * @param {number} ms — таймаут в миллисекундах
   * @returns {Promise<Response>}
   */
  function fetchWithTimeout(url, ms) {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms); // прервать запрос через ms
    return fetch(url, { signal: controller.signal });
  }

  /**
   * Скачать ролик YouTube, перебирая Piped-сервисы.
   * @param {object} job — задача (нужен job.source)
   * @returns {Promise<object>} запись файла
   */
  async function downloadFromYoutube(job) {
    const youtubeId = extractYoutubeId(job.source);

    // Пользовательский сервис из localStorage имеет приоритет
    const customApi = (localStorage.getItem('ytApi') || '').replace(/\/$/, '');
    const instances = customApi
      ? [customApi, ...PIPED_INSTANCES]
      : PIPED_INSTANCES;

    for (const base of instances) {
      try {
        setStatus('Скачивание', 1, 'Ищу ролик через ' + new URL(base).host + '…');

        // 1. Получить метаданные ролика (список потоков)
        const metaResp = await fetchWithTimeout(`${base}/streams/${youtubeId}`, 15000);
        if (!metaResp.ok) continue; // сервис не ответил — пробуем следующий
        const meta = await metaResp.json();

        // 2. Выбрать лучший mp4-поток с аудио (videoOnly=false)
        const stream = (meta.videoStreams || [])
          .filter((s) => !s.videoOnly && /mp4/i.test((s.mimeType || '') + (s.format || '')))
          .sort((a, b) => (b.height || 0) - (a.height || 0))[0];
        if (!stream) continue; // нет подходящего потока

        setStatus('Скачивание', 2, `Скачиваю ролик (${stream.quality || 'mp4'})…`);

        // 3. Скачать сам поток
        const resp = await fetch(stream.url);
        if (!resp.ok) continue;

        const total = +resp.headers.get('content-length') || 0;
        const reader = resp.body.getReader();
        const chunks = [];
        let received = 0;

        // 4. Читать поток порциями, обновляя прогресс
        for (;;) {
          if (cancelFlag) throw new Error('Отменено');
          const { done, value } = await reader.read();
          if (done) break;

          chunks.push(value);
          received += value.length;

          // Прогресс скачивания — от 2% до 7% (5% на скачивание)
          const pct = total ? (received / total) * 5 : 0;
          setStatus(
            'Скачивание',
            2 + pct,
            `Скачиваю ролик… ${Math.round(received / 1048576)}` +
              (total ? ` из ${Math.round(total / 1048576)}` : '') +
              ' МБ'
          );
        }

        // Слишком маленький поток — почти наверняка битый
        if (received < 50000) continue;

        // 5. Собрать File из полученных частей
        const safeName =
          (meta.title || youtubeId)
            .replace(/[^\wа-яё -]+/gi, '')
            .trim()
            .slice(0, 60) || youtubeId;

        const file = new File(chunks, safeName + '.mp4', { type: 'video/mp4' });

        if (meta.title) job.title = meta.title; // обновить название задачи

        // 6. Сохранить файл и вернуть его запись
        return (files[job.source] = {
          file,
          url: URL.createObjectURL(file),
          name: safeName + '.mp4',
          key: 'yt_' + youtubeId,
        });
      } catch (err) {
        if (cancelFlag) throw err; // отмена — выходим сразу
        // иначе — пробуем следующий сервис
      }
    }

    throw new Error(
      'Не удалось скачать ролик: публичные сервисы часто недоступны. ' +
        'Скачайте видео любым способом и загрузите файлом.'
    );
  }

  /* ============================================================
   * СЕКЦИЯ 8. АНАЛИЗ ЗВУКА И РАСПОЗНАВАНИЕ РЕЧИ
   * ============================================================ */

  /**
   * Декодировать звук из видеофайла в моно PCM 16 кГц.
   * 16 кГц — стандартная частота для Whisper.
   * @param {File} file
   * @returns {Promise<Float32Array>} звуковые сэмплы
   */
  async function decodeAudio(file) {
    // 1. Декодировать через браузерный AudioContext
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const buffer = await ctx.decodeAudioData(await file.arrayBuffer());
    ctx.close(); // освободить ресурсы

    // 2. Пересэмплировать в 16000 Гц через OfflineAudioContext
    const offline = new OfflineAudioContext(
      1,                                       // 1 канал (моно)
      Math.ceil(buffer.duration * 16000),      // длина в сэмплах
      16000                                    // частота дискретизации
    );
    const source = offline.createBufferSource();
    source.buffer = buffer;
    source.connect(offline.destination);
    source.start();

    const rendered = await offline.startRendering();
    return rendered.getChannelData(0);
  }

  /**
   * Распознать речь через Whisper (transformers.js).
   * Обрабатывает звук окнами по 5 минут, чтобы не переполнить память.
   * @param {Float32Array} pcm
   * @param {string} model — tiny / base / small
   * @returns {Promise<Array<{t: string, s: number, e: number}>>}
   */
  async function transcribe(pcm, model) {
    // 1. Загрузить библиотеку transformers.js с CDN
    const { pipeline } = await import(
      'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.0.2'
    );

    // 2. Создать пайплайн распознавания речи
    const asr = await pipeline(
      'automatic-speech-recognition',
      'Xenova/whisper-' + model, // модель: tiny/base/small
      {
        // Колбэк прогресса загрузки модели
        progress_callback: (p) => {
          if (p.status === 'progress') {
            setStatus(
              'Распознавание речи',
              8 + p.progress * 0.04, // 8%–12% на загрузку модели
              'Загружаю модель речи… ' + Math.round(p.progress) + '%'
            );
          }
        },
      }
    );

    const step = 16000 * 300; // окно 5 минут = 300 секунд * 16000 Гц
    const words = [];         // результат: массив слов с таймкодами

    // 3. Обработать звук окнами по 5 минут
    for (let offset = 0; offset < pcm.length; offset += step) {
      if (cancelFlag) throw new Error('Отменено');

      const startTime = offset / 16000; // абсолютное время начала окна

      // Распознать одно окно
      const result = await asr(
        pcm.subarray(offset, Math.min(pcm.length, offset + step)),
        {
          chunk_length_s: 30,       // внутренний чанк модели — 30 сек
          stride_length_s: 5,       // перекрытие чанков — 5 сек
          return_timestamps: 'word', // вернуть таймкоды для каждого слова
          task: 'transcribe',       // задача: транскрипция
        }
      );

      // 4. Собрать слова с абсолютными таймкодами
      for (const chunk of result.chunks) {
        const s = chunk.timestamp[0] ?? 0; // начало относительно окна
        words.push({
          t: chunk.text.trim(),
          s: startTime + s,                                     // абсолютное начало
          e: startTime + (chunk.timestamp[1] ?? s + 0.4),      // абсолютный конец
        });
      }

      // Обновить прогресс: 12%–60% на распознавание
      const done = Math.min(100, Math.round(((offset + step) / pcm.length) * 100));
      setStatus(
        'Распознавание речи',
        12 + Math.min(48, done * 0.48),
        'Распознаю речь… ' + done + '% (на слабом ПК это несколько минут)'
      );
    }

    return words;
  }

  /**
   * Полный анализ файла: звук + громкость + слова.
   * Результат кэшируется в file.analysis, чтобы не делать дважды.
   * @param {object} file — запись из files
   * @param {string} model — модель Whisper
   */
  async function analyze(file, model) {
    if (file.analysis) return file.analysis; // уже анализировали

    setStatus('Анализ звука', 3, 'Читаю звук…');
    const pcm = await decodeAudio(file.file);
    const duration = pcm.length / 16000;

    // 1. Посчитать среднюю громкость по секундам
    //    Нужна для оценки «энергии» фрагмента при подборе моментов
    const loudness = [];
    for (let s = 0; s < duration; s++) {
      const slice = pcm.subarray(s * 16000, (s + 1) * 16000);
      let sum = 0;
      for (const v of slice) sum += v * v; // сумма квадратов
      loudness.push(Math.sqrt(sum / (slice.length || 1))); // RMS
    }

    // 2. 90-й процентиль громкости — «эталон громкого звука»
    const p90 =
      [...loudness].sort((a, b) => a - b)[Math.floor(loudness.length * 0.9)] || 1;

    // 3. Распознать речь
    const words = await transcribe(pcm, model);

    // 4. Закэшировать и вернуть
    return (file.analysis = { words, loudness, p90, duration });
  }

  /* ============================================================
   * СЕКЦИЯ 9. ПОДБОР МОМЕНТОВ (РЕКУРСИВНЫЙ ПОИСК)
   * ============================================================ */

  /**
   * Разбить слова на чанки по 3 слова — для отображения субтитров.
   * @param {object} analysis
   * @param {number} start
   * @param {number} end
   * @returns {Array<{s: number, e: number, t: string}>}
   */
  function buildChunks(analysis, start, end) {
    // Слова, попадающие в диапазон (с небольшим допуском)
    const inRange = analysis.words.filter(
      (w) => w.s >= start - 0.05 && w.e <= end + 0.3
    );

    const chunks = [];
    for (let i = 0; i < inRange.length; i += 3) {
      const group = inRange.slice(i, i + 3);
      chunks.push({
        s: group[0].s,
        // конец не короче 0.3 сек — чтобы короткое слово успело прочитаться
        e: Math.max(group[group.length - 1].e, group[0].s + 0.3),
        t: group.map((w) => w.t).join(' '),
      });
    }
    return chunks;
  }

  /**
   * Сформировать заголовок и хэштеги для фрагмента.
   * Заголовок = первое предложение. Хэштеги = частые длинные слова.
   * @param {object} analysis
   * @param {number} start
   * @param {number} end
   */
  function buildMeta(analysis, start, end) {
    // Текст фрагмента
    const text = analysis.words
      .filter((w) => w.e > start && w.s < end)
      .map((w) => w.t)
      .join(' ');

    // Заголовок — первое предложение, обрезанное до 70 символов
    let title = text.split(/(?<=[.!?…])\s/)[0] || 'Клип';
    if (title.length > 70) title = title.slice(0, 70).replace(/\s\S*$/, '');

    // Частотный анализ слов для хэштегов
    const freq = {};
    text
      .toLowerCase()
      .split(/\s+/)
      .map((w) => w.replace(/[.,!?…:;"'()—-]/g, '')) // убрать пунктуацию
      .filter((w) => w.length >= 5 && !STOP_WORDS.has(w)) // только значимые
      .forEach((w) => {
        freq[w] = (freq[w] || 0) + 1;
      });

    // Топ-5 самых частых → хэштеги
    const tags = Object.entries(freq)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([w]) => '#' + w);

    return { title, tags };
  }

  /**
   * Оценить фрагмент по трём факторам:
   *   - средняя громкость (энергия)
   *   - плотность речи (слов в секунду)
   *   - эмоциональные знаки (! ? …)
   * @returns {number} оценка 0–100
   */
  function scoreFragment(analysis, start, end) {
    const words = analysis.words.filter((w) => w.e > start && w.s < end);

    // Средняя громкость в диапазоне
    const loudSlice = analysis.loudness.slice(
      Math.floor(start),
      Math.ceil(end)
    );
    const avgLoud =
      loudSlice.reduce((a, b) => a + b, 0) / (loudSlice.length || 1);

    const text = words.map((w) => w.t).join(' ');

    // Итоговая формула: 40% громкость + 40% плотность + 20% эмоции
    return Math.round(
      100 *
        Math.min(
          1,
          0.4 * Math.min(1, avgLoud / analysis.p90) +
            0.4 * Math.min(1, words.length / (end - start) / 3) +
            0.2 * Math.min(1, (text.match(/[!?…]/g) || []).length / 4)
        )
    );
  }

  /**
   * РЕКУРСИВНЫЙ подбор моментов.
   * Идея: найти лучший кандидат, добавить в результат,
   * затем рекурсивно искать следующий, который не пересекается
   * с уже выбранными. Базовый случай — набрали нужное количество.
   *
   * @param {object} analysis
   * @param {number} count — сколько моментов нужно
   * @param {number} length — длина одного момента (сек)
   * @param {Array<[number, number]>} usedRanges — уже использованные ранее
   * @returns {Array<object>} выбранные моменты
   */
  function pickMoments(analysis, count, length, usedRanges) {
    // 1. Собрать всех кандидатов: скользящее окно с шагом 5 секунд
    const candidates = [];
    for (let start = 0; start + length <= analysis.duration + 1; start += 5) {
      const words = analysis.words.filter(
        (w) => w.s >= start && w.e <= start + length
      );

      if (words.length < 5) continue; // слишком мало речи

      const s = words[0].s;
      const e = words[words.length - 1].e;

      if (e - s < length * 0.6) continue; // речь занимает < 60% окна

      candidates.push({ s, e, score: scoreFragment(analysis, s, e) });
    }

    // 2. Отсортировать по убыванию оценки
    candidates.sort((a, b) => b.score - a.score);

    // 3. Рекурсивный отбор
    return selectRecursive(candidates, count, [], usedRanges, analysis);
  }

  /**
   * РЕКУРСИВНАЯ функция отбора непересекающихся моментов.
   *
   * Базовый случай: remaining === 0 (набрали нужное) или
   *                 candidates.length === 0 (кончились кандидаты).
   *
   * Шаг: ищем первого кандидата, не пересекающегося с уже выбранными,
   *      добавляем его и рекурсивно вызываем для хвоста списка.
   *
   * @param {Array} candidates — оставшиеся кандидаты (отсортированы по score)
   * @param {number} remaining — сколько ещё нужно выбрать
   * @param {Array} selected — уже выбранные
   * @param {Array<[number, number]>} usedRanges — использованные ранее
   * @param {object} analysis
   * @returns {Array<object>} итоговый список с метаданными и чанками
   */
  function selectRecursive(candidates, remaining, selected, usedRanges, analysis) {
    // ---- БАЗОВЫЙ СЛУЧАЙ ----
    if (remaining === 0 || candidates.length === 0) {
      // Сортируем по времени и обогащаем метаданными
      return selected
        .sort((a, b) => a.s - b.s)
        .map((c) => ({
          ...c,
          ...buildMeta(analysis, c.s, c.e),
          chunks: buildChunks(analysis, c.s, c.e),
        }));
    }

    // ---- РЕКУРСИВНЫЙ ШАГ ----
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];

      // Проверка пересечения с уже выбранными в этой сессии
      const overlapsSelected = selected.some(
        (s) => candidate.s < s.e && candidate.e > s.s
      );
      // Проверка пересечения с использованными ранее (из localStorage)
      const overlapsUsed = usedRanges.some(
        ([s, e]) => candidate.s < e && candidate.e > s
      );
      if (overlapsSelected || overlapsUsed) continue;

      // Берём кандидата и ищем остальные из хвоста списка
      const rest = candidates.slice(i + 1);
      return selectRecursive(
        rest,
        remaining - 1,
        [...selected, candidate],
        usedRanges,
        analysis
      );
    }

    // Не нашли подходящего кандидата — возвращаем что есть
    return selectRecursive([], remaining, selected, usedRanges, analysis);
  }

  /* ============================================================
   * СЕКЦИЯ 10. РЕНДЕР КЛИПА (canvas + MediaRecorder)
   * ============================================================ */

  /** Глобальные объекты для рендера (создаются один раз). */
  let audioCtx, audioDest, renderVideo, adVideo;

  /** Флаг хромакея — обновляется на каждой задаче. */
  let chromakeyOn = true;

  /**
   * Инициализировать объекты для рендера (один раз).
   * Создаёт AudioContext, MediaStreamDestination и два <video>.
   */
  function setupRendering() {
    if (audioCtx) return; // уже инициализировано

    audioCtx = new AudioContext();
    audioDest = audioCtx.createMediaStreamDestination();

    renderVideo = document.createElement('video');
    adVideo = document.createElement('video');

    // playsInline — чтобы iOS не открывал видео на весь экран
    renderVideo.playsInline = adVideo.playsInline = true;

    adVideo.src = 'assets/advertisement.mp4'; // встроенная реклама

    // Подключить звук обоих видео к общему аудиопотоку
    for (const el of [renderVideo, adVideo]) {
      audioCtx.createMediaElementSource(el).connect(audioDest);
    }
  }

  /** Холст для рендера вертикального клипа. */
  const canvas = document.createElement('canvas');
  canvas.width = VIDEO_WIDTH;
  canvas.height = VIDEO_HEIGHT;
  const ctx = canvas.getContext('2d');

  /** Отдельный холст для обработки хромакея. */
  const keyCanvas = document.createElement('canvas');
  const keyCtx = keyCanvas.getContext('2d', { willReadFrequently: true });

  /**
   * Нарисовать кадр «в обложку» (crop по центру).
   * @param {HTMLVideoElement|HTMLCanvasElement} source
   * @param {number} w — ширина источника
   * @param {number} h — высота источника
   * @param {boolean} blur — размытие (для фона)
   */
  function drawCover(source, w, h, blur) {
    // Масштаб: blur → заполнить (crop), без blur → вписать (contain)
    const scale = blur
      ? Math.max(VIDEO_WIDTH / w, VIDEO_HEIGHT / h)
      : Math.min(VIDEO_WIDTH / w, VIDEO_HEIGHT / h);

    ctx.filter = blur ? 'blur(28px) brightness(.65)' : 'none';
    ctx.drawImage(
      source,
      (VIDEO_WIDTH - w * scale) / 2,   // центрирование по X
      (VIDEO_HEIGHT - h * scale) / 2,  // центрирование по Y
      w * scale,
      h * scale
    );
    ctx.filter = 'none'; // сбросить фильтр
  }

  /**
   * Нарисовать субтитры для текущего времени.
   * @param {Array} chunks — чанки по 3 слова
   * @param {number} time — текущее время (сек)
   * @param {object} config — настройки (style, font_size, sub_pos, sub_anim)
   */
  function drawSubtitles(chunks, time, config) {
    // Найти чанк, в который попадает текущее время
    const chunk = chunks.find((c) => time >= c.s && time < c.e + 0.05);
    if (!chunk || !chunk.t) return;

    // Цвет: hex из настроек или из палитры
    const color = /^#/.test(config.style)
      ? config.style
      : SUBTITLE_COLORS[config.style] || '#ffffff';

    // Возраст чанка — для анимации
    const age = time - chunk.s;

    // Базовый размер шрифта (84 → 56 px)
    let size = Math.round((config.font_size || 84) * 2 / 3);

    ctx.save();
    ctx.font = `800 ${size}px system-ui, Arial`;

    const text = chunk.t.toUpperCase(); // субтитры капсом

    // Уменьшить шрифт, если текст не влезает в ширину
    while (ctx.measureText(text).width > VIDEO_WIDTH - 70 && size > 28) {
      size -= 4;
      ctx.font = `800 ${size}px system-ui, Arial`;
    }

    // Позиция по вертикали
    const position = config.sub_pos;
    const animation = config.sub_anim;

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.translate(
      VIDEO_WIDTH / 2,
      position === 'top'
        ? 250
        : position === 'center'
        ? VIDEO_HEIGHT / 2
        : VIDEO_HEIGHT * 0.78 // снизу — 78% высоты
    );

    // Анимация появления
    if (animation === 'pop') {
      const scale = 0.7 + 0.3 * Math.min(1, age / 0.13); // выпрыгивание за 0.13 с
      ctx.scale(scale, scale);
    }
    if (animation === 'fade') {
      ctx.globalAlpha = Math.min(1, age / 0.15); // плавное проявление за 0.15 с
    }

    // Обводка + заливка
    ctx.lineJoin = 'round';
    ctx.lineWidth = size / 5; // толщина обводки = 1/5 размера шрифта
    ctx.strokeStyle = '#000';
    ctx.strokeText(text, 0, 0);
    ctx.fillStyle = color;
    ctx.fillText(text, 0, 0);
    ctx.restore();
  }

  /**
   * Наложить рекламу с хромакеем (зелёный фон → прозрачность).
   * Пиксели, где зелёный заметно доминирует, становятся прозрачными.
   */
  function drawAd() {
    // Высота рекламы пропорциональна её соотношению сторон
    const adHeight = Math.round(
      VIDEO_WIDTH * adVideo.videoHeight / adVideo.videoWidth
    );

    keyCanvas.width = VIDEO_WIDTH;
    keyCanvas.height = adHeight;
    keyCtx.drawImage(adVideo, 0, 0, VIDEO_WIDTH, adHeight);

    if (chromakeyOn) {
      // Попиксельный обход: зелёный фон → alpha = 0
      const frame = keyCtx.getImageData(0, 0, VIDEO_WIDTH, adHeight);
      const pixels = frame.data;

      for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i];     // красный
        const g = pixels[i + 1]; // зелёный
        const b = pixels[i + 2]; // синий
        // Условие хромакея: зелёный > 140 и доминирует над r и b в 1.5 раза
        if (g > 140 && g > r * 1.5 && g > b * 1.5) pixels[i + 3] = 0;
      }
      keyCtx.putImageData(frame, 0, 0);
    }

    // Наложить рекламу по центру
    ctx.drawImage(keyCanvas, 0, (VIDEO_HEIGHT - adHeight) / 2);
  }

  /**
   * Универсальное ожидание: повторяет проверку cond(),
   * пока не выполнится или не истечёт таймаут.
   *
   * РЕКУРСИЯ: check() вызывает сам себя через setTimeout,
   * пока не выполнится условие или не истечёт время.
   *
   * @param {() => boolean} cond — условие готовности
   * @param {number} timeoutMs — максимальное время ожидания
   * @param {number} intervalMs — интервал между проверками
   * @returns {Promise<boolean>} true — дождались, false — таймаут
   */
  function waitFor(cond, timeoutMs = 5000, intervalMs = 50) {
    return new Promise((resolve) => {
      const startedAt = Date.now();

      const check = () => {
        if (cond()) return resolve(true);                        // дождались
        if (Date.now() - startedAt >= timeoutMs) return resolve(false); // таймаут
        setTimeout(check, intervalMs); // рекурсивный вызов через таймер
      };
      check();
    });
  }

  /**
   * Записать фрагмент в видеофайл.
   * @param {object} file — запись из files (нужен file.url)
   * @param {object} clip — { s, e, chunks }
   * @param {object} config — настройки
   * @param {(p: number) => void} onProgress — колбэк прогресса (0–1)
   * @returns {Promise<{blob: string, ext: string}>}
   */
  async function renderClip(file, clip, config, onProgress) {
    setupRendering();
    await audioCtx.resume(); // разблокировать аудио после жеста пользователя

    // Источник рекламы: своя или встроенная
    const adSource =
      config.ad_src && ads[config.ad_src]
        ? ads[config.ad_src].url
        : 'assets/advertisement.mp4';
    chromakeyOn = config.ad_key !== false;

    // Загрузить рекламу, если ещё не загружена
    if (adVideo.dataset.src !== adSource || adVideo.readyState < 2) {
      adVideo.src = adSource;
      adVideo.dataset.src = adSource;
      await waitFor(() => adVideo.readyState >= 2, 5000);
    }

    // Загрузить исходное видео
    renderVideo.src = file.url;
    await waitFor(() => renderVideo.readyState >= 1, 5000);

    // Собрать общий поток: canvas (видео) + audioDest (звук)
    const stream = canvas.captureStream(30); // 30 fps
    audioDest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));

    // Выбрать лучший поддерживаемый формат
    const mime = [
      'video/mp4;codecs=avc1,mp4a.40.2',
      'video/webm;codecs=vp9,opus',
      'video/webm',
    ].find((m) => MediaRecorder.isTypeSupported(m));

    const parts = [];
    const recorder = new MediaRecorder(stream, {
      mimeType: mime,
      videoBitsPerSecond: 6e6, // 6 Мбит/с — баланс качества и размера
    });
    recorder.ondataavailable = (e) => e.data.size && parts.push(e.data);
    const stopped = new Promise((resolve) => { recorder.onstop = resolve; });

    // Перемотать на начало фрагмента
    renderVideo.pause();
    renderVideo.currentTime = clip.s;
    await waitFor(() => !renderVideo.seeking, 3000);

    // Точка вставки рекламы (середина клипа)
    const midTime = config.insert_ad
      ? clip.s + (clip.e - clip.s) / 2
      : Infinity;

    let phase = 'main';       // 'main' — основное видео, 'ad' — реклама
    let frozenFrame = null;   // замороженный кадр под рекламу
    let adMid = midTime;

    recorder.start(250); // собирать данные каждые 250 мс
    await renderVideo.play();

    // Главный цикл рендера: requestAnimationFrame
    await new Promise((resolve, reject) => {
      const tick = () => {
        if (cancelFlag) return reject(new Error('Отменено'));

        // Прогресс от 0 до 1
        onProgress((renderVideo.currentTime - clip.s) / (clip.e - clip.s));

        if (phase === 'main') {
          // Конец фрагмента
          if (renderVideo.currentTime >= clip.e || renderVideo.ended) {
            return resolve();
          }

          // Дошли до точки рекламы
          if (renderVideo.currentTime >= adMid) {
            renderVideo.pause();

            // Заморозить кадр — под ним будет реклама
            frozenFrame = document.createElement('canvas');
            frozenFrame.width = renderVideo.videoWidth;
            frozenFrame.height = renderVideo.videoHeight;
            frozenFrame.getContext('2d').drawImage(renderVideo, 0, 0);

            phase = 'ad';
            adMid = Infinity; // больше не сработает
            adVideo.currentTime = 0;
            adVideo.play();
          } else {
            // Основной кадр: размытый фон + чёткое видео + субтитры
            drawCover(renderVideo, renderVideo.videoWidth, renderVideo.videoHeight, true);
            drawCover(renderVideo, renderVideo.videoWidth, renderVideo.videoHeight, false);
            drawSubtitles(clip.chunks, renderVideo.currentTime, config);
          }
        }

        if (phase === 'ad') {
          // Фон: размытый замороженный кадр
          drawCover(frozenFrame, frozenFrame.width, frozenFrame.height, true);
          drawCover(frozenFrame, frozenFrame.width, frozenFrame.height, false);

          // Реклама с хромакеем
          drawAd();

          // Реклама закончилась — вернуться к основному видео
          if (adVideo.ended) {
            phase = 'main';
            renderVideo.play();
          }
        }

        requestAnimationFrame(tick); // следующий кадр
      };
      tick();
    }).finally(() => {
      // В любом случае остановить видео
      renderVideo.pause();
      adVideo.pause();
    });

    recorder.stop();
    await stopped;

    return {
      blob: URL.createObjectURL(new Blob(parts, { type: mime.split(';')[0] })),
      ext: mime.includes('mp4') ? 'mp4' : 'webm',
    };
  }

  /* ============================================================
   * СЕКЦИЯ 11. ЗАДАЧИ (полная нарезка и пересборка)
   * ============================================================ */

  /**
   * Полная задача: скачать → распознать → подобрать → записать.
   * @param {object} job
   */
  async function runCut(job) {
    // 1. Получить файл: из загруженных или скачать с YouTube
    const file = files[job.source] || (await downloadFromYoutube(job));
    const config = job.cfg;

    // 2. Анализ звука и распознавание речи
    const analysis = await analyze(file, config.model);
    if (!analysis.words.length) throw new Error('Речь не распознана.');

    // 3. Подобрать моменты (рекурсивный поиск)
    setStatus('Подбор моментов', 62, 'Ищу лучшие моменты…');
    const prevRecord = history.find((x) => x.project === job.key);
    const selected = pickMoments(
      analysis,
      config.clips,
      config.length,
      getUsed(job.key)
    );

    // Если новых моментов нет — сообщить и выйти
    if (!selected.length) {
      if (prevRecord) {
        setStatus(
          'Готово',
          100,
          'Новых моментов в этом ролике не осталось — всё уже нарезано.'
        );
        await new Promise((r) => setTimeout(r, 2500));
        return;
      }
      throw new Error('Подходящих моментов не нашлось.');
    }

    // 4. Подготовить запись истории
    const recordId = prevRecord ? prevRecord.id : job.id;
    const clipNames = prevRecord ? [...prevRecord.clips] : [];
    const used = getUsed(job.key);
    let clipNumber = clipNames.length;

    // 5. Записать каждый клип по очереди
    for (const [i, clip] of selected.entries()) {
      clipNumber++;
      const baseProgress = 62 + (i / selected.length) * 36;

      setStatus(
        'Нарезка',
        baseProgress,
        `Клип ${clipNumber}: ${Math.round(clip.s)}с – ${Math.round(clip.e)}с`
      );

      const result = await renderClip(file, clip, config, (p) =>
        setStatus(
          'Нарезка',
          baseProgress + (p * 36) / selected.length,
          `Клип ${clipNumber}: записываю ${Math.round(p * 100)}%`
        )
      );

      // Сохранить клип и его метаданные
      const name = `clip_${clipNumber}.${result.ext}`;
      blobs[recordId + '/' + name] = result.blob;
      clipNames.push(name);
      infos[recordId + ':' + clipNumber] = {
        i: clipNumber,
        start: clip.s,
        end: clip.e,
        score: clip.score,
        title: clip.title,
        tags: clip.tags,
        chunks: clip.chunks.map((k) => [
          +k.s.toFixed(2),
          +k.e.toFixed(2),
          k.t,
        ]),
      };

      // Запомнить использованный таймкод
      used.push([clip.s, clip.e]);
      setUsed(job.key, used);
    }

    // 6. Обновить историю
    if (prevRecord) {
      prevRecord.clips = clipNames;
      prevRecord.rev = Date.now();
      prevRecord.status = 'done';
      prevRecord.settings = config;
    } else {
      history.unshift({
        id: recordId,
        title: job.title,
        source: job.source,
        project: job.key,
        status: 'done',
        clips: clipNames,
        created: new Date().toLocaleString('ru'),
        settings: config,
        rev: Date.now(),
      });
    }

    setStatus('Готово', 100, 'Клипы готовы.');
    await new Promise((r) => setTimeout(r, 1500));
  }

  /**
   * Пересборка одного клипа после правок в редакторе.
   * @param {object} job
   */
  async function runRerender(job) {
    const record = history.find((x) => x.id === job.d.id);
    const file = files[job.source];
    if (!file) throw new Error('Исходный файл не загружен в эту сессию.');

    const n = job.d.n;
    const name = record.clips.find((x) => x.startsWith(`clip_${n}.`));
    const info = infos[record.id + ':' + n];
    const start = +job.d.start;
    const end = +job.d.end;

    // Чанки: либо переданные из редактора, либо пересоздать из анализа
    const chunks = Array.isArray(job.d.chunks)
      ? job.d.chunks.map((k) => ({ s: +k[0], e: +k[1], t: k[2] }))
      : file.analysis
      ? buildChunks(file.analysis, start, end)
      : [];

    setStatus('Нарезка', 10, `Клип ${n}: пересборка`);
    const result = await renderClip(
      file,
      { s: start, e: end, chunks },
      job.cfg,
      (p) =>
        setStatus(
          'Нарезка',
          10 + p * 88,
          `Клип ${n}: записываю ${Math.round(p * 100)}%`
        )
    );

    // Заменить blob и метаданные
    blobs[record.id + '/' + name] = result.blob;
    Object.assign(info, {
      start,
      end,
      chunks: chunks.map((k) => [
        +k.s.toFixed(2),
        +k.e.toFixed(2),
        k.t,
      ]),
    });
    record.rev = Date.now();

    setStatus('Готово', 100, 'Клип обновлён.');
    await new Promise((r) => setTimeout(r, 1500));
  }

  /* ============================================================
   * СЕКЦИЯ 12. ZIP-ЭКСПОРТ (без сжатия)
   * ============================================================ */

  /**
   * Таблица CRC32 для ZIP-заголовков.
   * Стандартный полином 0xEDB88320.
   */
  const CRC_TABLE = (() => {
    const table = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      }
      table[n] = c >>> 0;
    }
    return table;
  })();

  /**
   * Посчитать CRC32 для массива байт.
   * @param {Uint8Array} bytes
   * @returns {number}
   */
  const crc32 = (bytes) => {
    let c = -1;
    for (const b of bytes) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8);
    return (~c) >>> 0;
  };

  /**
   * Скачать все клипы записи + titles.txt в ZIP-архиве.
   * ZIP собирается вручную без сжатия (stored method).
   * @param {string} id — id записи истории
   */
  ENGINE.zip = async (id) => {
    const record = history.find((x) => x.id === id);
    const encoder = new TextEncoder();
    const entries = []; // [имя, байты]
    let titles = '';

    // 1. Собрать клипы и их заголовки
    for (const name of record.clips) {
      const url = blobs[id + '/' + name];
      if (!url) continue;

      entries.push([
        name,
        new Uint8Array(await (await fetch(url)).arrayBuffer()),
      ]);

      const clipIndex = (name.match(/\d+/) || [1])[0];
      const info = infos[id + ':' + clipIndex];
      if (info) titles += `${name}\n${info.title}\n${info.tags.join(' ')}\n\n`;
    }

    // 2. Добавить titles.txt
    if (titles) entries.push(['titles.txt', encoder.encode(titles)]);

    // 3. Собрать локальные заголовки и центральный каталог
    const localParts = [], centralParts = [];
    let offset = 0;

    for (const [name, data] of entries) {
      const nameBytes = encoder.encode(name);
      const crc = crc32(data);

      // Локальный заголовок файла (30 байт)
      const local = new DataView(new ArrayBuffer(30));
      [
        [0, 0x04034b50, 4],   // сигнатура
        [4, 20, 2],           // версия
        [6, 0x0800, 2],       // флаги (UTF-8)
        [10, 0, 2],           // метод (stored)
        [12, 0x21, 2],        // время
        [14, crc, 4],         // CRC32
        [18, data.length, 4], // сжатый размер
        [22, data.length, 4], // исходный размер
        [26, nameBytes.length, 2], // длина имени
      ].forEach(([o, v, s]) =>
        s === 4 ? local.setUint32(o, v, true) : local.setUint16(o, v, true)
      );

      // Центральная запись каталога (46 байт)
      const central = new DataView(new ArrayBuffer(46));
      [
        [0, 0x02014b50, 4],       // сигнатура
        [4, 20, 2],               // версия создателя
        [6, 20, 2],               // версия
        [8, 0x0800, 2],           // флаги
        [12, 0, 2],               // метод
        [14, 0x21, 2],            // время
        [16, crc, 4],             // CRC32
        [20, data.length, 4],     // сжатый размер
        [24, data.length, 4],     // исходный размер
        [28, nameBytes.length, 2],// длина имени
        [42, offset, 4],          // смещение локального заголовка
      ].forEach(([o, v, s]) =>
        s === 4 ? central.setUint32(o, v, true) : central.setUint16(o, v, true)
      );

      localParts.push(local, nameBytes, data);
      centralParts.push(central, nameBytes);
      offset += 30 + nameBytes.length + data.length;
    }

    // 4. End of Central Directory (22 байта)
    const centralSize = centralParts.reduce(
      (sum, x) => sum + (x.byteLength ?? x.length),
      0
    );
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);    // сигнатура
    end.setUint16(8, entries.length, true);// записей на диске
    end.setUint16(10, entries.length, true);// всего записей
    end.setUint32(12, centralSize, true);  // размер каталога
    end.setUint32(16, offset, true);       // смещение каталога

    // 5. Скачать
    const link = document.createElement('a');
    link.href = URL.createObjectURL(
      new Blob([...localParts, ...centralParts, end], { type: 'application/zip' })
    );
    link.download = 'clips.zip';
    link.click();
  };
})();ъ
