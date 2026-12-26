(() => {
  'use strict';

  const TERMS = window.BIO_TERMS || [];
  const SECTIONS = window.BIO_SECTIONS || {};
  const PAIR_TIPS = window.BIO_PAIR_TIPS || {};
  const BY_ID = Object.fromEntries(TERMS.map((t) => [t.id, t]));

  const STORAGE_KEY = 'bio_trivial_state_v1';
  const APP_URL = 'https://minitoryhaku-svg.github.io/biotrivial/';
  const DIFFICULTY_LABELS = {
    all: 'Все уровни',
    easy: 'Лёгкий',
    medium: 'Средний',
    hard: 'Высший'
  };

  let store = loadStore();

  let activeTab = 'train';
  let selectedSection = 'anatomy'; // default popular medical-exam section
  let selectedDifficulty = 'all';  // 'all' | 'easy' | 'medium' | 'hard'
  let selectedSubtopic = 'all';
  let selectedMode = 'c2t';        // 'c2t' (clue -> term) | 't2c' (term -> clue) | 'mixed'
  let selectedLength = '10';       // '10' | '20' | 'all'

  let quiz = {
    active: false,
    isFixMode: false,
    customLabel: null,
    queue: [],
    index: 0,
    correct: 0,
    streak: 0,
    maxStreak: 0,
    answered: false,
    currentOptions: [],
    roundMistakes: []
  };

  let refFilterSection = 'all';
  let refFilterDifficulty = 'all';
  let refFilterTopic = 'all';
  let refSearchQuery = '';
  let refHideAnswers = false;
  let lastFilteredRef = TERMS.slice();
  let deferredInstallPrompt = null;

  const $ = (id) => document.getElementById(id);

  function loadStore() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw || raw.length > 200000) return defaultStore();
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaultStore();
      const safeTheme = ['system', 'light', 'dark'].includes(parsed.theme) ? parsed.theme : 'system';
      const mastered = {};
      if (parsed.mastered && typeof parsed.mastered === 'object') {
        for (const [k, v] of Object.entries(parsed.mastered)) {
          if (v === true && BY_ID[k]) mastered[k] = true;
        }
      }
      const mistakes = {};
      if (parsed.mistakes && typeof parsed.mistakes === 'object') {
        for (const [k, v] of Object.entries(parsed.mistakes)) {
          if (BY_ID[k] && v && typeof v === 'object') {
            mistakes[k] = {
              wrongId: BY_ID[v.wrongId] ? v.wrongId : null,
              direction: v.direction === 't2c' ? 't2c' : 'c2t',
              count: Number.isFinite(v.count) ? Math.max(1, Math.min(999, Math.trunc(v.count))) : 1,
              updatedAt: Number.isFinite(v.updatedAt) ? v.updatedAt : Date.now()
            };
          }
        }
      }
      return { theme: safeTheme, mastered, mistakes };
    } catch {
      return defaultStore();
    }
  }

  function defaultStore() {
    return { theme: 'system', mastered: {}, mistakes: {} };
  }

  function saveStore() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(store)); } catch {}
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatBioText(raw) {
    let text = escapeHtml(raw);
    text = text.replace(/\b(Ca|Fe|Mg)(\d*[+-])/g, '$1<sup>$2</sup>');
    text = text.replace(/\b(Na|K)(\+)/g, '$1<sup>$2</sup>');
    text = text.replace(/\b(O|H|CO|F)(2|1)\b/g, '$1<sub>$2</sub>');
    text = text.replace(/H2O/g, 'H<sub>2</sub>O');
    text = text.replace(/CO2/g, 'CO<sub>2</sub>');
    return text;
  }

  function shuffle(arr) {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  // Percentage tier helper: 0–29% Red | 30–59% Yellow | 60–100% Lime-Green
  function getPctTier(pct) {
    if (pct < 30) return 'low';
    if (pct < 60) return 'mid';
    return 'high';
  }

  // Uniform-length answer display text (prevents "longest option = correct" cheat!)
  function optionTextFor(item, direction) {
    return direction === 'c2t' ? item.term : item.clue;
  }

  // Pick 2 smart distractors prioritizing BOTH semantic similarity AND closest text length!
  function pickBalancedOptions(targetItem, direction) {
    const targetLen = optionTextFor(targetItem, direction).length;
    const seen = new Set([targetItem.id]);

    function rankByLength(list) {
      return list
        .map((c) => ({
          item: c,
          diff: Math.abs(optionTextFor(c, direction).length - targetLen) + Math.random() * 4
        }))
        .sort((a, b) => a.diff - b.diff)
        .map((x) => x.item);
    }

    const distractors = [];

    // 1. Curated confusables sorted by closest length
    const confList = (targetItem.confusables || [])
      .map((id) => BY_ID[id])
      .filter((c) => c && !seen.has(c.id));

    for (const c of rankByLength(confList)) {
      seen.add(c.id);
      distractors.push(c);
      if (distractors.length === 2) break;
    }

    // 2. Same topic/section sorted by closest length
    if (distractors.length < 2) {
      const samePool = TERMS.filter((c) => !seen.has(c.id) && (c.topic === targetItem.topic || c.section === targetItem.section));
      for (const c of rankByLength(samePool)) {
        seen.add(c.id);
        distractors.push(c);
        if (distractors.length === 2) break;
      }
    }

    // 3. Fallback across all terms sorted by closest length
    if (distractors.length < 2) {
      const restPool = TERMS.filter((c) => !seen.has(c.id));
      for (const c of rankByLength(restPool)) {
        seen.add(c.id);
        distractors.push(c);
        if (distractors.length === 2) break;
      }
    }

    return shuffle([targetItem, ...distractors]);
  }

  function buildErrorExplanation(correctItem, wrongItem, direction) {
    const customTip = PAIR_TIPS[`${correctItem.id}|${wrongItem.id}`];

    let whyWrongHtml = '';
    if (customTip) {
      whyWrongHtml = formatBioText(customTip);
    } else if (direction === 'c2t') {
      whyWrongHtml = `Ты выбрал(а) <strong>«${escapeHtml(wrongItem.term)}»</strong> — но это понятие означает другое: ${formatBioText(wrongItem.clue)}.`;
    } else {
      whyWrongHtml = `Выбранное определение относится к термину <strong>«${escapeHtml(wrongItem.term)}»</strong>, а в вопросе спрашивалось про <strong>«${escapeHtml(correctItem.term)}»</strong>.`;
    }

    const rightSummaryHtml = `<strong>${escapeHtml(correctItem.term)}</strong> — ${formatBioText(correctItem.clue)}. ${formatBioText(correctItem.note)}`;
    return { whyWrongHtml, rightSummaryHtml };
  }

  function buildPreFixHint(item, prevWrongItem, direction) {
    if (!prevWrongItem) {
      return `В прошлый раз здесь была ошибка (подтема «${escapeHtml(item.topic)}»). Вспомни ключевое отличие и выбери правильный вариант.`;
    }
    if (direction === 'c2t') {
      return `В прошлый раз ты выбрал(а) <strong>«${escapeHtml(prevWrongItem.term)}»</strong> — но это «${formatBioText(prevWrongItem.clue)}». Посмотри на описание ниже и выбери правильный термин.`;
    }
    return `В прошлый раз ты выбрал(а) определение от термина <strong>«${escapeHtml(prevWrongItem.term)}»</strong>. Вспомни главный признак для термина ниже (подтема «${escapeHtml(item.topic)}»).`;
  }

  // ==================== THEME ====================
  const systemThemeMedia = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  const THEME_ICONS = {
    system: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor"/>',
    light: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"/>',
    dark: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>'
  };

  function applyTheme() {
    const root = document.documentElement;
    const btn = $('theme-btn');
    const icon = $('theme-icon');
    if (store.theme === 'system') {
      root.removeAttribute('data-theme');
      if (icon) icon.innerHTML = THEME_ICONS.system;
      btn.title = 'Тема: как в системе';
    } else if (store.theme === 'dark') {
      root.setAttribute('data-theme', 'dark');
      if (icon) icon.innerHTML = THEME_ICONS.dark;
      btn.title = 'Тема: тёмная';
    } else {
      root.setAttribute('data-theme', 'light');
      if (icon) icon.innerHTML = THEME_ICONS.light;
      btn.title = 'Тема: светлая';
    }
  }

  function toggleTheme() {
    const order = ['system', 'light', 'dark'];
    store.theme = order[(order.indexOf(store.theme) + 1) % order.length];
    saveStore();
    applyTheme();
  }

  if (systemThemeMedia && systemThemeMedia.addEventListener) {
    systemThemeMedia.addEventListener('change', () => { if (store.theme === 'system') applyTheme(); });
  }

  // ==================== NAVIGATION ====================
  function switchTab(tab) {
    activeTab = tab;
    document.querySelectorAll('.tab-panel').forEach((el) => el.classList.toggle('active', el.id === `tab-${tab}`));
    document.querySelectorAll('.nav-btn, .mob-nav-btn').forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === tab));

    if (tab === 'train' && !quiz.active) {
      showTrainSubView('setup');
      renderSetup();
    } else if (tab === 'mistakes') {
      renderMistakesTab();
    } else if (tab === 'reference') {
      renderReference();
    }
  }

  function showTrainSubView(name) {
    $('view-setup').classList.toggle('hidden', name !== 'setup');
    $('view-quiz').classList.toggle('hidden', name !== 'quiz');
    $('view-results').classList.toggle('hidden', name !== 'results');
  }

  function updateBadges() {
    const count = Object.keys(store.mistakes).filter((id) => BY_ID[id]).length;
    const d = $('nav-mistakes-badge-desktop');
    const m = $('nav-mistakes-badge-mobile');
    if (count > 0) {
      d.textContent = count; d.classList.remove('hidden');
      m.textContent = count; m.classList.remove('hidden');
      $('quick-mistakes-count').textContent = count;
      $('quick-mistakes-btn').classList.remove('hidden');
    } else {
      d.classList.add('hidden');
      m.classList.add('hidden');
      $('quick-mistakes-btn').classList.add('hidden');
    }
    $('nav-all-badge-desktop').textContent = String(TERMS.length);
    $('mob-all-label').textContent = `Все (${TERMS.length})`;
  }

  // ==================== SETUP SCREEN ====================
  function renderSetup() {
    const total = TERMS.length;
    const mastered = TERMS.filter((t) => store.mastered[t.id]).length;
    const overallPct = total ? Math.round((mastered / total) * 100) : 0;
    const overallEl = $('overall-mastered');
    overallEl.textContent = `${overallPct}%`;
    overallEl.className = 'mastery-value' + (mastered > 0 ? ` pct-${getPctTier(overallPct)}` : '');

    const list = [
      SECTIONS.botany,
      SECTIONS.invertebrates,
      SECTIONS.vertebrates,
      SECTIONS.anatomy,
      SECTIONS.molecular,
      SECTIONS.general11,
      {
        id: 'all',
        title: `Все разделы (${total})`,
        shortTitle: 'Все разделы',
        description: 'Полный экзаменационный микс для поступающих в мединститут.'
      }
    ].filter(Boolean);

    const grid = $('section-grid');
    grid.innerHTML = '';

    list.forEach((sec) => {
      let items = sec.id === 'all' ? TERMS : TERMS.filter((t) => t.section === sec.id);
      if (selectedDifficulty !== 'all') {
        items = items.filter((t) => (t.difficulty || 'medium') === selectedDifficulty);
      }
      const done = items.filter((t) => store.mastered[t.id]).length;
      const pct = items.length ? Math.round((done / items.length) * 100) : 0;
      const tier = done > 0 ? getPctTier(pct) : '';

      const card = document.createElement('button');
      card.type = 'button';
      card.className = `level-card${selectedSection === sec.id ? ' selected' : ''}${sec.id === 'all' ? ' is-wide' : ''}`;
      const titleText = sec.id === 'all' ? `Все разделы (${items.length})` : sec.title;
      card.innerHTML = `
        <div class="level-card-top">
          <span class="level-card-title">${escapeHtml(titleText)}</span>
          <span class="level-radio" aria-hidden="true"></span>
        </div>
        <div class="level-card-desc">${escapeHtml(sec.description)}</div>
        <div class="level-foot">
          <div class="mini-track"><div class="mini-fill${tier ? ' pct-bg-' + tier : ''}" style="width:${pct}%"></div></div>
          <span class="mini-pct${tier ? ' pct-' + tier : ''}">${pct}%</span>
        </div>
      `;
      card.addEventListener('click', () => {
        selectedSection = sec.id;
        selectedSubtopic = 'all';
        renderSetup();
      });
      grid.appendChild(card);
    });

    renderSubtopicChips();
    updateBadges();
  }

  function renderSubtopicChips() {
    const block = $('subtopic-block');
    const container = $('subtopic-chips');
    if (selectedSection === 'all') {
      block.classList.add('hidden');
      return;
    }

    let sectionItems = TERMS.filter((t) => t.section === selectedSection);
    if (selectedDifficulty !== 'all') {
      sectionItems = sectionItems.filter((t) => (t.difficulty || 'medium') === selectedDifficulty);
    }
    const topics = Array.from(new Set(sectionItems.map((t) => t.topic)));
    if (selectedSubtopic !== 'all' && !topics.includes(selectedSubtopic)) {
      selectedSubtopic = 'all';
    }
    if (topics.length <= 1) {
      block.classList.add('hidden');
      return;
    }

    block.classList.remove('hidden');
    container.innerHTML = '';
    ['all', ...topics].forEach((topic) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `chip${selectedSubtopic === topic ? ' active' : ''}`;
      btn.textContent = topic === 'all' ? 'Все подтемы' : topic;
      btn.addEventListener('click', () => {
        selectedSubtopic = topic;
        renderSubtopicChips();
      });
      container.appendChild(btn);
    });
  }

  // ==================== QUIZ ENGINE ====================
  function getDirection() {
    if (selectedMode === 'mixed') return Math.random() < 0.5 ? 'c2t' : 't2c';
    return selectedMode;
  }

  function getActivePool() {
    let pool = selectedSection === 'all'
      ? TERMS.slice()
      : TERMS.filter((t) => t.section === selectedSection);
    if (selectedDifficulty !== 'all') {
      pool = pool.filter((t) => (t.difficulty || 'medium') === selectedDifficulty);
    }
    if (selectedSection !== 'all' && selectedSubtopic !== 'all') {
      pool = pool.filter((t) => t.topic === selectedSubtopic);
    }
    return pool;
  }

  function startStandardQuiz() {
    $('anticheat-banner').classList.add('hidden');
    const pool = getActivePool();
    const withErr = shuffle(pool.filter((t) => store.mistakes[t.id]));
    const unmastered = shuffle(pool.filter((t) => !store.mistakes[t.id] && !store.mastered[t.id]));
    const mastered = shuffle(pool.filter((t) => !store.mistakes[t.id] && store.mastered[t.id]));
    const ordered = [...withErr, ...unmastered, ...mastered];

    const limit = selectedLength === 'all' ? ordered.length : Math.min(Number(selectedLength), ordered.length);
    const chosen = shuffle(ordered.slice(0, limit));

    quiz = {
      active: true,
      isFixMode: false,
      customLabel: selectedSubtopic !== 'all' ? selectedSubtopic : null,
      queue: chosen.map((item) => ({ item, direction: getDirection(), previousWrongId: null })),
      index: 0,
      correct: 0,
      streak: 0,
      maxStreak: 0,
      answered: false,
      currentOptions: [],
      roundMistakes: []
    };

    switchTab('train');
    showTrainSubView('quiz');
    renderQuizQuestion();
  }

  function startCustomListQuiz(itemsList, labelText) {
    if (!itemsList || itemsList.length === 0) return;
    $('anticheat-banner').classList.add('hidden');
    quiz = {
      active: true,
      isFixMode: false,
      customLabel: labelText || null,
      queue: shuffle(itemsList).map((item) => ({ item, direction: getDirection(), previousWrongId: null })),
      index: 0,
      correct: 0,
      streak: 0,
      maxStreak: 0,
      answered: false,
      currentOptions: [],
      roundMistakes: []
    };
    switchTab('train');
    showTrainSubView('quiz');
    renderQuizQuestion();
  }

  function startFixMistakesQuiz(specificItems) {
    let entries = [];
    if (Array.isArray(specificItems) && specificItems.length > 0) {
      entries = specificItems.map((m) => ({
        item: m.item,
        direction: m.direction || 'c2t',
        previousWrongId: m.chosen ? m.chosen.id : null
      }));
    } else {
      entries = Object.entries(store.mistakes)
        .filter(([id]) => BY_ID[id])
        .map(([id, meta]) => ({
          item: BY_ID[id],
          direction: meta.direction || 'c2t',
          previousWrongId: meta.wrongId || null
        }));
    }
    if (entries.length === 0) {
      switchTab('mistakes');
      return;
    }

    quiz = {
      active: true,
      isFixMode: true,
      customLabel: null,
      queue: shuffle(entries),
      index: 0,
      correct: 0,
      streak: 0,
      maxStreak: 0,
      answered: false,
      currentOptions: [],
      roundMistakes: []
    };

    switchTab('train');
    showTrainSubView('quiz');
    renderQuizQuestion();
  }

  function renderQuizQuestion() {
    const entry = quiz.queue[quiz.index];
    if (!entry) { finishQuiz(); return; }

    quiz.answered = false;
    const { item, direction, previousWrongId } = entry;
    const total = quiz.queue.length;

    const basePill = quiz.isFixMode
      ? 'Исправление ошибок'
      : quiz.customLabel
        ? quiz.customLabel
        : selectedSection === 'all'
          ? 'Все разделы'
          : (SECTIONS[selectedSection]?.shortTitle || 'Тест');
    const pillText = (!quiz.isFixMode && !quiz.customLabel && selectedDifficulty !== 'all')
      ? `${basePill} · ${DIFFICULTY_LABELS[selectedDifficulty]}`
      : basePill;

    $('quiz-mode-pill').textContent = pillText;
    $('quiz-progress-text').textContent = `${quiz.index + 1} / ${total}`;
    $('quiz-progress-bar').style.width = `${Math.round((quiz.index / total) * 100)}%`;

    const streakWrap = $('quiz-streak-wrap');
    streakWrap.classList.toggle('hidden', quiz.streak < 2);
    $('quiz-streak-text').textContent = String(quiz.streak);

    const fixCard = $('fix-context-card');
    if (quiz.isFixMode) {
      const prevWrong = previousWrongId ? BY_ID[previousWrongId] : null;
      $('fix-context-body').innerHTML = buildPreFixHint(item, prevWrong, direction);
      fixCard.classList.remove('hidden');
    } else {
      fixCard.classList.add('hidden');
    }

    const promptCard = $('prompt-card');
    if (direction === 'c2t') {
      promptCard.classList.remove('is-term-prompt');
      $('prompt-subtitle').textContent = 'К какому понятию это относится?';
      $('prompt-value').innerHTML = formatBioText(item.clue);
    } else {
      promptCard.classList.add('is-term-prompt');
      $('prompt-subtitle').textContent = 'Что верно для этого понятия?';
      $('prompt-value').textContent = item.term;
    }

    promptCard.classList.remove('is-entering');
    void promptCard.offsetWidth;
    promptCard.classList.add('is-entering');

    let options = pickBalancedOptions(item, direction);
    if (quiz.isFixMode && previousWrongId && BY_ID[previousWrongId] && !options.some((o) => o.id === previousWrongId)) {
      const others = options.filter((o) => o.id !== item.id);
      options = shuffle([item, BY_ID[previousWrongId], others[0]]);
    }
    quiz.currentOptions = options;

    const listEl = $('options-list');
    listEl.innerHTML = '';

    options.forEach((opt, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `option-btn${direction === 'c2t' ? ' is-short' : ''}`;
      btn.dataset.id = opt.id;
      const contentHtml = direction === 'c2t' ? escapeHtml(opt.term) : formatBioText(opt.clue);
      btn.innerHTML = `
        <span class="option-num">${i + 1}</span>
        <span class="option-label">${contentHtml}</span>
      `;
      btn.addEventListener('click', () => handleAnswer(opt.id));
      listEl.appendChild(btn);
    });

    const fb = $('feedback-card');
    fb.classList.add('hidden');
    fb.classList.remove('is-correct', 'is-wrong');
  }

  function handleAnswer(chosenId) {
    if (quiz.answered) return;
    quiz.answered = true;

    const entry = quiz.queue[quiz.index];
    const { item, direction } = entry;
    const chosenItem = BY_ID[chosenId];
    const isCorrect = chosenId === item.id;

    Array.from($('options-list').children).forEach((btn) => {
      btn.disabled = true;
      const id = btn.dataset.id;
      if (id === item.id) btn.classList.add('correct');
      else if (id === chosenId) btn.classList.add('wrong', 'is-shaking');
      else btn.classList.add('muted');
    });

    const fb = $('feedback-card');
    const fbHeader = $('feedback-header');
    const fbBody = $('feedback-body');

    if (isCorrect) {
      quiz.correct++;
      quiz.streak++;
      if (quiz.streak > quiz.maxStreak) quiz.maxStreak = quiz.streak;

      store.mastered[item.id] = true;
      if (quiz.isFixMode && store.mistakes[item.id]) delete store.mistakes[item.id];
      saveStore();
      updateBadges();

      fb.classList.add('is-correct');
      fbHeader.textContent = quiz.isFixMode ? 'Ошибка исправлена' : 'Верно';
      fbBody.innerHTML = `
        <div class="explain-row">
          <strong>${escapeHtml(item.term)}</strong> — ${formatBioText(item.note)}
        </div>
      `;
    } else {
      quiz.streak = 0;
      const explanation = buildErrorExplanation(item, chosenItem, direction);

      store.mistakes[item.id] = {
        wrongId: chosenItem.id,
        direction,
        count: (store.mistakes[item.id]?.count || 0) + 1,
        updatedAt: Date.now()
      };
      delete store.mastered[item.id];
      saveStore();
      updateBadges();

      if (!quiz.roundMistakes.some((m) => m.item.id === item.id)) {
        quiz.roundMistakes.push({ item, chosen: chosenItem, direction, explanation });
      }

      if (quiz.isFixMode) {
        quiz.queue.push({ item, direction, previousWrongId: chosenItem.id });
      }

      fb.classList.add('is-wrong');
      fbHeader.textContent = 'Нет, это ошибка';
      fbBody.innerHTML = `
        <div class="explain-row">
          <div class="explain-title">Почему выбранный ответ не подходит</div>
          <div>${explanation.whyWrongHtml}</div>
        </div>
        <div class="explain-row">
          <div class="explain-title">Правильный ответ</div>
          <div>${explanation.rightSummaryHtml}</div>
        </div>
      `;
    }

    const streakWrap = $('quiz-streak-wrap');
    streakWrap.classList.toggle('hidden', quiz.streak < 2);
    $('quiz-streak-text').textContent = String(quiz.streak);

    $('next-question-btn').textContent = quiz.index === quiz.queue.length - 1 ? 'Итоги' : 'Дальше';
    fb.classList.remove('hidden', 'is-entering');
    void fb.offsetWidth;
    fb.classList.add('is-entering');
  }

  function nextQuestion() {
    if (!quiz.answered) return;
    if (quiz.index < quiz.queue.length - 1) {
      quiz.index++;
      renderQuizQuestion();
    } else {
      finishQuiz();
    }
  }

  function finishQuiz() {
    quiz.active = false;
    $('quiz-progress-bar').style.width = '100%';
    showTrainSubView('results');

    const total = quiz.queue.length;
    const pct = total ? Math.round((quiz.correct / total) * 100) : 100;
    const wrongPct = 100 - pct;
    const tier = getPctTier(pct);

    // Current section mastery percentage
    const sectionPool = getActivePool();
    const sectionMastered = sectionPool.filter((t) => store.mastered[t.id]).length;
    const sectionPct = sectionPool.length ? Math.round((sectionMastered / sectionPool.length) * 100) : 0;

    $('result-badge').textContent = quiz.isFixMode ? 'Работа над ошибками завершена' : 'Итог по процентуре';

    const pctEl = $('result-percent');
    pctEl.textContent = `${pct}%`;
    pctEl.className = `result-score pct-${tier}`;

    const meterEl = $('result-meter-fill');
    meterEl.style.width = `${pct}%`;
    meterEl.className = `result-meter-fill pct-bg-${tier}`;

    const rightPctEl = $('result-right-pct');
    rightPctEl.textContent = `${pct}%`;
    rightPctEl.className = `metric-val pct-${tier}`;

    $('result-wrong-pct').textContent = `${wrongPct}%`;
    $('result-section-pct').textContent = `${sectionPct}%`;

    if (quiz.isFixMode) {
      $('result-message').textContent = 'Все ошибки из этого списка разобраны и закреплены.';
    } else if (pct >= 95) {
      $('result-message').textContent = 'Блестящий результат — уровень полного владения программой.';
    } else if (pct >= 85) {
      $('result-message').textContent = 'Сильный результат — высокий уровень готовности к вступительному экзамену.';
    } else if (pct >= 60) {
      $('result-message').textContent = 'Хорошая база! Разбери оставшиеся ошибки ниже, чтобы довести раздел до 100%.';
    } else if (pct >= 30) {
      $('result-message').textContent = 'Средний уровень — пройди «Исправить ошибки», чтобы закрыть основные пробелы.';
    } else {
      $('result-message').textContent = 'Пока много пробелов — начни с разбора ошибок ниже и справочника «Все темы».';
    }

    const errCount = quiz.roundMistakes.length;
    const fixBtn = $('fix-round-mistakes-btn');
    const mistakesSection = $('result-mistakes-section');
    const mistakesList = $('result-mistakes-list');

    if (errCount > 0 && !quiz.isFixMode) {
      fixBtn.textContent = `Исправить ошибки (${errCount})`;
      fixBtn.classList.remove('hidden');
      mistakesSection.classList.remove('hidden');
      mistakesList.innerHTML = '';
      quiz.roundMistakes.forEach((m) => {
        mistakesList.appendChild(createMistakeCard(m.item, m.chosen, m.direction, m.explanation));
      });
    } else {
      fixBtn.classList.add('hidden');
      mistakesSection.classList.add('hidden');
    }

    updateBadges();
  }

  function createMistakeCard(item, chosenItem, direction, explanationObj, onFixSingle) {
    const exp = explanationObj || (chosenItem ? buildErrorExplanation(item, chosenItem, direction) : null);
    const card = document.createElement('div');
    card.className = 'mistake-item-card';

    const chosenLabel = chosenItem ? escapeHtml(chosenItem.term) : '—';
    card.innerHTML = `
      <div class="mistake-item-top">
        <div class="mistake-formula">${escapeHtml(item.term)}</div>
        <span class="mistake-level">${escapeHtml(SECTIONS[item.section]?.shortTitle || '')} · ${escapeHtml(item.topic)}</span>
      </div>
      <div class="mistake-compare">
        <span class="tag-wrong">Выбрано: ${chosenLabel}</span>
        <span class="tag-right">Верно: ${escapeHtml(item.term)}</span>
      </div>
      ${exp ? `<div class="muted-note" style="color:var(--c-text)">${exp.whyWrongHtml}</div>` : ''}
      <div class="muted-note">${formatBioText(item.clue)}. ${formatBioText(item.note)}</div>
    `;

    if (onFixSingle) {
      const row = document.createElement('div');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-secondary btn-sm fx-sink';
      btn.textContent = 'Повторить эту тему';
      btn.addEventListener('click', onFixSingle);
      row.appendChild(btn);
      card.appendChild(row);
    }

    return card;
  }

  // ==================== MISTAKES TAB ====================
  function renderMistakesTab() {
    const entries = Object.entries(store.mistakes)
      .filter(([id]) => BY_ID[id])
      .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));

    const emptyEl = $('mistakes-empty');
    const listEl = $('mistakes-cards-list');
    const startAllBtn = $('start-fix-all-btn');
    const clearBtn = $('clear-mistakes-btn');
    listEl.innerHTML = '';

    if (entries.length === 0) {
      emptyEl.classList.remove('hidden');
      startAllBtn.classList.add('hidden');
      clearBtn.classList.add('hidden');
      return;
    }

    emptyEl.classList.add('hidden');
    startAllBtn.textContent = `Исправить все (${entries.length})`;
    startAllBtn.classList.remove('hidden');
    clearBtn.classList.remove('hidden');

    entries.forEach(([id, meta]) => {
      const item = BY_ID[id];
      const chosenItem = meta.wrongId ? BY_ID[meta.wrongId] : null;
      const dir = meta.direction || 'c2t';
      listEl.appendChild(createMistakeCard(item, chosenItem, dir, null, () => {
        startFixMistakesQuiz([{ item, chosen: chosenItem, direction: dir }]);
      }));
    });
  }

  // ==================== REFERENCE TAB ====================
  function renderSectionChips() {
    const container = $('ref-section-filters');
    container.innerHTML = '';
    const allSecs = [{ id: 'all', shortTitle: 'Все разделы' }, ...Object.values(SECTIONS)];
    allSecs.forEach((sec) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `chip${refFilterSection === sec.id ? ' active' : ''}`;
      btn.textContent = sec.shortTitle;
      btn.addEventListener('click', () => {
        refFilterSection = sec.id;
        refFilterTopic = 'all';
        renderSectionChips();
        renderTopicChips();
        renderReference();
      });
      container.appendChild(btn);
    });
  }

  function renderDifficultyChips() {
    const container = $('ref-diff-filters');
    if (!container) return;
    container.innerHTML = '';
    ['all', 'easy', 'medium', 'hard'].forEach((diff) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `chip${refFilterDifficulty === diff ? ' active' : ''}`;
      btn.textContent = DIFFICULTY_LABELS[diff];
      btn.addEventListener('click', () => {
        refFilterDifficulty = diff;
        renderDifficultyChips();
        renderReference();
      });
      container.appendChild(btn);
    });
  }

  function renderTopicChips() {
    const container = $('ref-topic-filters');
    container.innerHTML = '';
    const base = refFilterSection === 'all' ? TERMS : TERMS.filter((t) => t.section === refFilterSection);
    const topics = ['all', ...Array.from(new Set(base.map((t) => t.topic)))];
    topics.forEach((tp) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `chip${refFilterTopic === tp ? ' active' : ''}`;
      btn.textContent = tp === 'all' ? 'Все подтемы' : tp;
      btn.addEventListener('click', () => {
        refFilterTopic = tp;
        renderTopicChips();
        renderReference();
      });
      container.appendChild(btn);
    });
  }

  function renderReference() {
    const q = refSearchQuery.trim().toLowerCase();
    const filtered = TERMS.filter((t) => {
      if (refFilterSection !== 'all' && t.section !== refFilterSection) return false;
      if (refFilterDifficulty !== 'all' && (t.difficulty || 'medium') !== refFilterDifficulty) return false;
      if (refFilterTopic !== 'all' && t.topic !== refFilterTopic) return false;
      if (!q) return true;
      return `${t.term} ${t.clue} ${t.note} ${t.topic}`.toLowerCase().includes(q);
    });

    lastFilteredRef = filtered;
    $('ref-count').textContent = filtered.length === TERMS.length
      ? `Всего: ${filtered.length}`
      : `Найдено: ${filtered.length} из ${TERMS.length}`;

    const startBtn = $('ref-start-all-btn');
    startBtn.disabled = filtered.length === 0;
    startBtn.textContent = filtered.length === TERMS.length
      ? `Пройти тест по всем (${filtered.length})`
      : `Тест по выбранным (${filtered.length})`;

    const listEl = $('ref-list');
    listEl.innerHTML = '';
    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="surface-card muted-note">Ничего не найдено — попробуйте другой запрос.</div>';
      return;
    }

    filtered.forEach((item) => {
      const card = document.createElement('div');
      card.className = `ref-card${refHideAnswers ? ' is-hidden-mode' : ''}`;

      let statusHtml = '';
      if (store.mistakes[item.id]) statusHtml = '<span class="ref-status is-err">Ошибка</span>';
      else if (store.mastered[item.id]) statusHtml = '<span class="ref-status is-done">Изучено</span>';
      else statusHtml = `<span class="ref-status">${escapeHtml(item.topic)}</span>`;

      const diffKey = item.difficulty || 'medium';
      const diffHtml = `<span class="ref-diff is-${diffKey}">${DIFFICULTY_LABELS[diffKey]}</span>`;

      card.innerHTML = `
        <div class="ref-card-top">
          <div class="ref-title">${escapeHtml(item.term)}</div>
          <div class="ref-meta-right">${diffHtml}${statusHtml}</div>
        </div>
        <div class="ref-clue ref-secret">${formatBioText(item.clue)}</div>
        <div class="ref-note ref-secret">${formatBioText(item.note)}</div>
        ${refHideAnswers ? '<div class="ref-reveal-hint">Нажмите, чтобы проверить себя</div>' : ''}
      `;

      if (refHideAnswers) {
        card.addEventListener('click', () => {
          card.classList.toggle('revealed');
          const hint = card.querySelector('.ref-reveal-hint');
          if (hint) hint.textContent = card.classList.contains('revealed') ? 'Скрыть обратно' : 'Нажмите, чтобы проверить себя';
        });
      }

      listEl.appendChild(card);
    });
  }

  // ==================== SHARE RESULT ====================
  async function shareQuizResult() {
    const total = quiz.queue.length;
    const pct = total ? Math.round((quiz.correct / total) * 100) : 100;
    const topic = quiz.isFixMode
      ? 'Исправление ошибок'
      : quiz.customLabel
        ? quiz.customLabel
        : selectedSection === 'all'
          ? 'Все разделы биологии'
          : (SECTIONS[selectedSection]?.title || 'Биология');

    const text = `Мой результат в БиоТривиал: ${pct}% по теме «${topic}». Проверь свою готовность к экзамену:`;
    const label = $('share-result-btn')?.querySelector('span');

    if (navigator.share) {
      try {
        await navigator.share({ title: 'БиоТривиал', text, url: APP_URL });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }

    try {
      await navigator.clipboard.writeText(`${text} ${APP_URL}`);
      if (label) {
        const orig = label.textContent;
        label.textContent = 'Скопировано';
        setTimeout(() => { label.textContent = orig; }, 2000);
      }
    } catch {
      window.prompt('Скопируйте результат:', `${text} ${APP_URL}`);
    }
  }

  // ==================== PWA & EVENTS ====================
  function setupPWA() {
    if ('serviceWorker' in navigator && location.protocol !== 'file:') {
      let reloadedForSw = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (reloadedForSw) return;
        reloadedForSw = true;
        location.reload();
      });
      navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then((reg) => {
        reg.update().catch(() => {});
      }).catch(() => {});
    }

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      $('trigger-native-install').classList.remove('hidden');
    });

    $('install-btn').addEventListener('click', () => {
      const ua = navigator.userAgent || '';
      const isIOS = /iPhone|iPad|iPod/i.test(ua);
      const isInApp = /Telegram|Instagram|FBAN|FBAV|WhatsApp|CriOS/i.test(ua);
      const tip = $('ios-inapp-tip');
      if (tip) tip.classList.toggle('hidden', !(isIOS && isInApp));
      $('install-modal').classList.remove('hidden');
    });
    $('close-install-modal').addEventListener('click', () => $('install-modal').classList.add('hidden'));
    $('install-modal').addEventListener('click', (e) => { if (e.target === $('install-modal')) $('install-modal').classList.add('hidden'); });

    $('trigger-native-install').addEventListener('click', async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      $('trigger-native-install').classList.add('hidden');
      $('install-modal').classList.add('hidden');
    });
  }

  function bindEvents() {
    $('theme-btn').addEventListener('click', toggleTheme);
    $('brand-home-btn').addEventListener('click', () => {
      quiz.active = false;
      switchTab('train');
      showTrainSubView('setup');
      renderSetup();
    });

    document.querySelectorAll('.nav-btn, .mob-nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.tab !== 'train') quiz.active = false;
        switchTab(btn.dataset.tab);
      });
    });

    $('difficulty-group').querySelectorAll('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedDifficulty = btn.dataset.difficulty;
        $('difficulty-group').querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
        renderSetup();
      });
    });

    $('mode-group').querySelectorAll('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedMode = btn.dataset.mode;
        $('mode-group').querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      });
    });

    $('length-group').querySelectorAll('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedLength = btn.dataset.length;
        $('length-group').querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      });
    });

    $('start-quiz-btn').addEventListener('click', startStandardQuiz);
    $('quick-mistakes-btn').addEventListener('click', () => startFixMistakesQuiz());
    $('exit-quiz-btn').addEventListener('click', () => {
      quiz.active = false;
      showTrainSubView('setup');
      renderSetup();
    });
    $('next-question-btn').addEventListener('click', nextQuestion);

    $('fix-round-mistakes-btn').addEventListener('click', () => startFixMistakesQuiz(quiz.roundMistakes));
    $('share-result-btn').addEventListener('click', shareQuizResult);
    $('retry-same-btn').addEventListener('click', () => {
      if (quiz.isFixMode) startFixMistakesQuiz();
      else startStandardQuiz();
    });
    $('back-to-setup-btn').addEventListener('click', () => {
      showTrainSubView('setup');
      renderSetup();
    });

    $('start-fix-all-btn').addEventListener('click', () => startFixMistakesQuiz());
    $('go-train-from-empty-btn').addEventListener('click', () => switchTab('train'));
    $('clear-mistakes-btn').addEventListener('click', () => {
      if (confirm('Очистить весь список сохранённых ошибок?')) {
        store.mistakes = {};
        saveStore();
        updateBadges();
        renderMistakesTab();
      }
    });

    $('ref-start-all-btn').addEventListener('click', () => {
      const lbl = lastFilteredRef.length === TERMS.length ? `Все (${TERMS.length})` : `Выбранные (${lastFilteredRef.length})`;
      startCustomListQuiz(lastFilteredRef, lbl);
    });

    $('ref-toggle-blur-btn').addEventListener('click', () => {
      refHideAnswers = !refHideAnswers;
      $('ref-toggle-blur-btn').textContent = refHideAnswers ? 'Показать определения' : 'Скрыть определения';
      renderReference();
    });

    $('ref-search').addEventListener('input', (e) => {
      refSearchQuery = e.target.value;
      renderReference();
    });

    $('contact-btn').addEventListener('click', () => $('contact-modal').classList.remove('hidden'));
    $('close-contact-modal').addEventListener('click', () => $('contact-modal').classList.add('hidden'));
    $('contact-modal').addEventListener('click', (e) => { if (e.target === $('contact-modal')) $('contact-modal').classList.add('hidden'); });

    function handleReset() {
      if (confirm('Сбросить весь прогресс и список ошибок?')) {
        store.mastered = {};
        store.mistakes = {};
        saveStore();
        updateBadges();
        renderSetup();
        if (activeTab === 'mistakes') renderMistakesTab();
        if (activeTab === 'reference') renderReference();
        $('contact-modal').classList.add('hidden');
      }
    }

    $('reset-progress-btn').addEventListener('click', handleReset);
    $('reset-progress-modal-btn').addEventListener('click', handleReset);

    // Anti-cheat: annul and reset active test immediately when user leaves app / switches tab
    function annulActiveQuiz() {
      if (!quiz.active || quiz.isFixMode) return;
      quiz.active = false;
      quiz.queue = [];
      quiz.index = 0;
      quiz.correct = 0;
      quiz.streak = 0;
      quiz.answered = false;
      quiz.roundMistakes = [];
      showTrainSubView('setup');
      renderSetup();
      $('anticheat-banner').classList.remove('hidden');
    }

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        annulActiveQuiz();
      }
    });

    window.addEventListener('pagehide', annulActiveQuiz);

    document.addEventListener('contextmenu', (e) => {
      if (quiz.active) e.preventDefault();
    });

    document.addEventListener('copy', (e) => {
      if (quiz.active) e.preventDefault();
    });

    document.addEventListener('keydown', (e) => {
      if (!quiz.active || activeTab !== 'train') return;
      if ((e.ctrlKey || e.metaKey) && ['c', 'u', 's', 'a'].includes(e.key.toLowerCase())) {
        e.preventDefault();
        return;
      }
      if (document.activeElement && document.activeElement.tagName === 'INPUT') return;
      if (!quiz.answered && ['1', '2', '3'].includes(e.key)) {
        const i = Number(e.key) - 1;
        if (quiz.currentOptions[i]) handleAnswer(quiz.currentOptions[i].id);
      } else if (quiz.answered && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        nextQuestion();
      }
    });
  }

  // ==================== INIT ====================
  applyTheme();
  bindEvents();
  setupPWA();
  renderSectionChips();
  renderDifficultyChips();
  renderTopicChips();
  renderSetup();

  const initialTab = new URLSearchParams(location.search).get('tab');
  if (initialTab === 'mistakes' || initialTab === 'reference') switchTab(initialTab);
})();
