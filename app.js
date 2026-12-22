(function () {
  const PACKS = window.PHRASE_PACKS || {};
  // Cloudflare Worker AI 接口地址（密钥托管于 Cloudflare Secret）
  const AI_EVAL_ENDPOINT = 'https://daily-phrases-api.cuitaishuai.workers.dev/api/evaluate';
  const AI_LOOKUP_ENDPOINT = 'https://daily-phrases-api.cuitaishuai.workers.dev/api/lookup';
  const VOCAB_STORAGE_KEYS = {
    en: 'daily_phrases_vocab_en_v1',
    pt: 'daily_phrases_vocab_pt_v1'
  };
  const LEGACY_VOCAB_KEY = 'daily_phrases_vocab_v1';
  const MAX_RECORD_MS = 15_000;
  const GROUP_SIZE = 25;

  // 每个板块各自独立维护掌握进度
  const masteredByLang = {
    en: loadMastered(PACKS.en.storageKey),
    pt: loadMastered(PACKS.pt.storageKey),
    market: loadMastered(PACKS.market.storageKey)
  };

  // 每个板块记住用户偏好的口音
  const accentByLang = {
    en: PACKS.en.accents[0].code,
    pt: PACKS.pt.accents[0].code,
    market: PACKS.market.accents[0].code
  };

  // 独立「英语生词库」与「葡语生词库」本地持久化状态（严格分开）
  const vocabByLang = loadVocabStore();

  const state = {
    currentLang: null, // null = 首页, 'en' = 英语, 'pt' = 葡语, 'market' = 超市实战
    tier: 'all',
    scene: 'all',
    search: '',
    groupIndex: 0,
    rate: 1,
    studyMode: 'normal',
    onlyUnmastered: false,
    revealedIds: new Set(),
    voices: [],
    activeSpeakBtn: null,
    recordings: new Map(),
    aiResults: new Map(),
    recordingKey: null,
    recordStopTimer: null,
    mediaRecorder: null,
    mediaStream: null,
    audioChunks: [],
    autoplayRunning: false,
    autoplayToken: 0,
    autoplayCurrentId: null,
    autoplayTimer: null,
    // 生词库抽屉 & 划词状态（en / pt 严格分离）
    vocabOpen: false,
    vocabLang: 'en', // 'en' | 'pt'
    pendingSelectionText: '',
    pendingSelectionLang: 'en'
  };

  // DOM 节点
  const homeViewEl = document.getElementById('homeView');
  const studyViewEl = document.getElementById('studyView');
  const homeEnMasteredEl = document.getElementById('homeEnMastered');
  const homePtMasteredEl = document.getElementById('homePtMastered');
  const homeMarketMasteredEl = document.getElementById('homeMarketMastered');
  const homeEnTotalEl = document.getElementById('homeEnTotal');
  const homePtTotalEl = document.getElementById('homePtTotal');
  const homeMarketTotalEl = document.getElementById('homeMarketTotal');
  const switchEnBtn = document.getElementById('switchEnBtn');
  const switchPtBtn = document.getElementById('switchPtBtn');
  const switchMarketBtn = document.getElementById('switchMarketBtn');

  const backHomeBtn = document.getElementById('backHomeBtn');
  const heroBadgeEl = document.getElementById('heroBadge');
  const heroTitleEl = document.getElementById('heroTitle');
  const heroDescEl = document.getElementById('heroDesc');
  const masteredCountEl = document.getElementById('masteredCount');
  const metricTotalEl = document.getElementById('metricTotal');

  const tierGroupEl = document.getElementById('tierGroup');
  const tierDescEl = document.getElementById('tierDesc');
  const sceneTabsEl = document.getElementById('sceneTabs');
  const searchInputEl = document.getElementById('searchInput');
  const accentGroupEl = document.getElementById('accentGroup');
  const blindToggleEl = document.getElementById('blindToggle');
  const quizToggleEl = document.getElementById('quizToggle');
  const autoplayBtnEl = document.getElementById('autoplayBtn');
  const unmasteredToggleEl = document.getElementById('unmasteredToggle');
  const groupBarEl = document.getElementById('groupBar');
  const phraseGridEl = document.getElementById('phraseGrid');
  const pagerFooterEl = document.getElementById('pagerFooter');
  const prevGroupBtn = document.getElementById('prevGroupBtn');
  const nextGroupBtn = document.getElementById('nextGroupBtn');
  const pagerInfoEl = document.getElementById('pagerInfo');
  const emptyStateEl = document.getElementById('emptyState');
  const resetFiltersBtn = document.getElementById('resetFiltersBtn');
  const resultSummaryEl = document.getElementById('resultSummary');
  const voiceInfoEl = document.getElementById('voiceInfo');
  const footerTipEl = document.getElementById('footerTip');
  const toastEl = document.getElementById('toast');

  // 划词与生词库抽屉 DOM
  const selectionFloatBtn = document.getElementById('selectionFloatBtn');
  const selectionContextMenu = document.getElementById('selectionContextMenu');
  const contextAddVocabBtn = document.getElementById('contextAddVocabBtn');
  const contextAddLabel = document.getElementById('contextAddLabel');
  const contextSelectionPreview = document.getElementById('contextSelectionPreview');
  const studyVocabLabel = document.getElementById('studyVocabLabel');
  const studyVocabCount = document.getElementById('studyVocabCount');
  const vocabBackdrop = document.getElementById('vocabBackdrop');
  const vocabDrawer = document.getElementById('vocabDrawer');
  const vocabDrawerBadge = document.getElementById('vocabDrawerBadge');
  const vocabDrawerTitle = document.getElementById('vocabDrawerTitle');
  const closeVocabBtn = document.getElementById('closeVocabBtn');
  const vocabTabGroup = document.getElementById('vocabTabGroup');
  const vocabAddForm = document.getElementById('vocabAddForm');
  const vocabInput = document.getElementById('vocabInput');
  const vocabFormHint = document.getElementById('vocabFormHint');
  const vocabListEl = document.getElementById('vocabList');
  const vocabEmptyEl = document.getElementById('vocabEmpty');
  const vocabEmptyTitleEl = document.getElementById('vocabEmptyTitle');
  const vocabEmptyDescEl = document.getElementById('vocabEmptyDesc');

  function readStorageArray(key) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function loadVocabStore() {
    const enSaved = readStorageArray(VOCAB_STORAGE_KEYS.en);
    const ptSaved = readStorageArray(VOCAB_STORAGE_KEYS.pt);
    if (enSaved !== null || ptSaved !== null) {
      return { en: enSaved || [], pt: ptSaved || [] };
    }
    // 兼容平滑迁移旧版混合存储
    const legacy = readStorageArray(LEGACY_VOCAB_KEY) || [];
    const store = {
      en: legacy.filter((x) => x && x.lang !== 'pt'),
      pt: legacy.filter((x) => x && x.lang === 'pt')
    };
    if (legacy.length > 0) {
      try {
        localStorage.setItem(VOCAB_STORAGE_KEYS.en, JSON.stringify(store.en));
        localStorage.setItem(VOCAB_STORAGE_KEYS.pt, JSON.stringify(store.pt));
      } catch {
        // 忽略
      }
    }
    return store;
  }

  function saveVocab(lang) {
    try {
      const key = VOCAB_STORAGE_KEYS[lang];
      if (key) localStorage.setItem(key, JSON.stringify(vocabByLang[lang]));
    } catch {
      // 忽略存储受限
    }
  }

  function updateVocabBadges() {
    document.querySelectorAll('[data-vocab-count="en"]').forEach((el) => {
      el.textContent = String(vocabByLang.en.length);
    });
    document.querySelectorAll('[data-vocab-count="pt"]').forEach((el) => {
      el.textContent = String(vocabByLang.pt.length);
    });
    if (studyVocabLabel && studyVocabCount) {
      const activeVocabLang = state.currentLang === 'en' ? 'en' : 'pt';
      studyVocabLabel.textContent = activeVocabLang === 'en' ? '英语生词' : '葡语生词';
      studyVocabCount.textContent = String(vocabByLang[activeVocabLang].length);
      studyVocabCount.classList.toggle('vocab-badge-en', activeVocabLang === 'en');
      studyVocabCount.classList.toggle('vocab-badge-pt', activeVocabLang === 'pt');
    }
  }

  function loadMastered(storageKey) {
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) return new Set();
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? new Set(parsed) : new Set();
    } catch {
      return new Set();
    }
  }

  function saveMastered(lang) {
    try {
      const pack = PACKS[lang];
      localStorage.setItem(pack.storageKey, JSON.stringify([...masteredByLang[lang]]));
    } catch {
      // 忽略存储受限情况
    }
  }

  function normalizeText(str) {
    return String(str)
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
  }

  let toastTimer = null;
  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, 2800);
  }

  function stopAutoplay(shouldRender = false) {
    if (!state.autoplayRunning && !state.autoplayCurrentId) return;
    state.autoplayRunning = false;
    state.autoplayToken += 1;
    state.autoplayCurrentId = null;
    clearTimeout(state.autoplayTimer);
    state.autoplayTimer = null;
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    updateAutoplayButton();
    if (shouldRender && state.currentLang) renderCards();
  }

  function stopAudioAndRecording() {
    stopAutoplay(false);
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    if (state.activeSpeakBtn) {
      state.activeSpeakBtn.classList.remove('is-speaking');
      state.activeSpeakBtn = null;
    }
    clearTimeout(state.recordStopTimer);
    state.recordStopTimer = null;
    if (state.mediaRecorder && state.mediaRecorder.state !== 'inactive') {
      state.mediaRecorder.stop();
    }
  }

  // ==================== 视图路由（首页 / #en / #pt） ====================
  function updateHomeMetrics() {
    homeEnMasteredEl.textContent = String(masteredByLang.en.size);
    homePtMasteredEl.textContent = String(masteredByLang.pt.size);
    homeMarketMasteredEl.textContent = String(masteredByLang.market.size);
    homeEnTotalEl.textContent = `/${PACKS.en.phrases.length}`;
    homePtTotalEl.textContent = `/${PACKS.pt.phrases.length}`;
    homeMarketTotalEl.textContent = `/${PACKS.market.phrases.length}`;
    switchEnBtn.textContent = `英语 · ${PACKS.en.phrases.length}`;
    switchPtBtn.textContent = `葡语 · ${PACKS.pt.phrases.length}`;
    switchMarketBtn.textContent = `超市实战 · ${PACKS.market.phrases.length}`;
  }

  function updateModeButtons() {
    const isBlind = state.studyMode === 'blind';
    const isQuiz = state.studyMode === 'quiz';
    blindToggleEl.classList.toggle('is-active', isBlind);
    blindToggleEl.setAttribute('aria-pressed', String(isBlind));
    quizToggleEl.classList.toggle('is-active', isQuiz);
    quizToggleEl.setAttribute('aria-pressed', String(isQuiz));
  }

  function updateAutoplayButton(currentIndex, totalInGroup) {
    autoplayBtnEl.classList.toggle('is-playing', state.autoplayRunning);
    autoplayBtnEl.setAttribute('aria-pressed', String(state.autoplayRunning));
    if (state.autoplayRunning && typeof currentIndex === 'number' && typeof totalInGroup === 'number') {
      autoplayBtnEl.textContent = `停止连播 ${currentIndex + 1}/${totalInGroup}`;
    } else if (state.autoplayRunning) {
      autoplayBtnEl.textContent = '停止连播';
    } else {
      autoplayBtnEl.textContent = '连播本组';
    }
  }

  function openHome(updateHash = true) {
    stopAudioAndRecording();
    state.currentLang = null;
    document.body.dataset.theme = 'home';
    document.title = `日常高频词组 · 英语 ${PACKS.en.phrases.length} & 葡萄牙语 ${PACKS.pt.phrases.length}`;
    updateHomeMetrics();
    homeViewEl.hidden = false;
    studyViewEl.hidden = true;
    if (updateHash && window.location.hash) {
      history.pushState(null, '', window.location.pathname + window.location.search);
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function openLanguage(lang, updateHash = true) {
    if (!PACKS[lang]) {
      openHome(updateHash);
      return;
    }
    stopAudioAndRecording();
    const pack = PACKS[lang];
    state.currentLang = lang;
    state.tier = 'all';
    state.scene = 'all';
    state.search = '';
    state.groupIndex = 0;
    state.studyMode = 'normal';
    state.onlyUnmastered = false;
    state.revealedIds.clear();

    document.body.dataset.theme = pack.theme;
    document.title = `${pack.name} · 日常高频词组`;

    homeViewEl.hidden = true;
    studyViewEl.hidden = false;

    updateHomeMetrics();
    updateVocabBadges();
    heroBadgeEl.textContent = pack.badge;
    heroTitleEl.textContent = pack.name;
    heroDescEl.textContent = pack.subtitle;
    metricTotalEl.textContent = `/${pack.phrases.length}`;
    searchInputEl.value = '';
    searchInputEl.placeholder = pack.searchPlaceholder;
    footerTipEl.textContent = pack.footerTip;

    updateModeButtons();
    updateAutoplayButton();
    unmasteredToggleEl.classList.remove('is-active');
    unmasteredToggleEl.setAttribute('aria-pressed', 'false');

    document.querySelectorAll('[data-switch-lang]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.switchLang === lang);
    });

    renderTierButtons();
    renderAccentButtons();
    renderSceneTabs();
    updateVoiceInfo();
    renderCards();

    if (updateHash && window.location.hash !== `#${lang}`) {
      window.location.hash = lang;
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function syncFromHash() {
    const hash = (window.location.hash || '').replace('#', '').toLowerCase();
    if (hash && PACKS[hash]) {
      openLanguage(hash, false);
    } else {
      openHome(false);
    }
  }

  // ==================== 语音合成 + 连播磨耳朵 ====================
  function loadVoices() {
    if (!('speechSynthesis' in window)) {
      voiceInfoEl.textContent = '当前浏览器不支持语音朗读';
      return;
    }
    state.voices = window.speechSynthesis.getVoices() || [];
    if (state.currentLang) updateVoiceInfo();
  }

  function pickBestVoice(accentCode) {
    const target = accentCode.toLowerCase();
    const langBase = target.split('-')[0];
    const exactPool = state.voices.filter((v) =>
      (v.lang || '').toLowerCase().replace('_', '-').startsWith(target)
    );
    const fallbackPool = state.voices.filter((v) =>
      (v.lang || '').toLowerCase().startsWith(langBase)
    );
    const pool = exactPool.length > 0 ? exactPool : fallbackPool;
    if (pool.length === 0) return { voice: null, exact: false };

    const priorityMatchers =
      langBase === 'pt'
        ? [
            (v) => /natural/i.test(v.name) && /raquel|duarte|fernanda|francisca|antonio/i.test(v.name),
            (v) => /natural/i.test(v.name),
            (v) => /google/i.test(v.name),
            (v) => /joana|catarina|helia|luciana/i.test(v.name),
            (v) => /microsoft/i.test(v.name)
          ]
        : [
            (v) => /natural/i.test(v.name) && /aria|jenny|guy|sonia|ryan|libby/i.test(v.name),
            (v) => /natural/i.test(v.name),
            (v) => /google/i.test(v.name),
            (v) => /samantha|ava|daniel|serena|alex/i.test(v.name),
            (v) => /microsoft/i.test(v.name)
          ];

    for (const match of priorityMatchers) {
      const found = pool.find(match);
      if (found) return { voice: found, exact: exactPool.length > 0 };
    }
    return { voice: pool[0], exact: exactPool.length > 0 };
  }

  function updateVoiceInfo() {
    if (!state.currentLang || !('speechSynthesis' in window)) return;
    const pack = PACKS[state.currentLang];
    const currentAccent = accentByLang[state.currentLang];
    const accentMeta = pack.accents.find((a) => a.code === currentAccent) || pack.accents[0];
    const rateLabel =
      state.rate === 1
        ? '常速'
        : state.rate === 0.75
          ? '0.75x 慢速'
          : state.rate === 0.5
            ? '0.5x 极慢速'
            : `${state.rate}x`;
    const { voice, exact } = pickBestVoice(currentAccent);

    if (voice) {
      const shortName = voice.name
        .replace(/Microsoft |Online \(Natural\) | - (English|Portuguese).*/gi, '')
        .trim();
      if (exact) {
        voiceInfoEl.textContent = `${accentMeta.label} · ${rateLabel}（${shortName || voice.lang}）`;
      } else {
        voiceInfoEl.textContent = `${accentMeta.label} · ${rateLabel}（已回退 ${shortName || voice.lang}）`;
      }
    } else {
      voiceInfoEl.textContent = `${accentMeta.label} · ${rateLabel}（建议在 Edge 打开以获取免费自然语音）`;
    }
  }

  function createUtterance(text, overrideAccent) {
    const fallbackAccent = state.currentLang ? accentByLang[state.currentLang] : 'en-US';
    const currentAccent = overrideAccent || fallbackAccent;
    const utterance = new SpeechSynthesisUtterance(text);
    const { voice } = pickBestVoice(currentAccent);
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang;
    } else {
      utterance.lang = currentAccent;
    }
    utterance.rate = state.rate;
    return utterance;
  }

  function speakText(text, btnEl, overrideAccent) {
    if (!overrideAccent && !state.currentLang) return;
    if (!('speechSynthesis' in window)) {
      showToast('当前浏览器不支持朗读，请使用 Edge 或 Chrome');
      return;
    }
    // 手动单点朗读时先停止连播，避免冲突
    if (state.autoplayRunning) stopAutoplay(true);

    window.speechSynthesis.cancel();
    if (state.activeSpeakBtn) {
      state.activeSpeakBtn.classList.remove('is-speaking');
      state.activeSpeakBtn = null;
    }

    const utterance = createUtterance(text, overrideAccent);
    if (btnEl) {
      btnEl.classList.add('is-speaking');
      state.activeSpeakBtn = btnEl;
    }

    const clearSpeaking = () => {
      if (btnEl) btnEl.classList.remove('is-speaking');
      if (state.activeSpeakBtn === btnEl) state.activeSpeakBtn = null;
    };

    utterance.onend = clearSpeaking;
    utterance.onerror = clearSpeaking;
    window.speechSynthesis.speak(utterance);
  }

  function speakOnceAsync(text, token) {
    return new Promise((resolve) => {
      if (token !== state.autoplayToken || !state.autoplayRunning) {
        resolve(false);
        return;
      }
      window.speechSynthesis.cancel();
      const utterance = createUtterance(text);
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok && token === state.autoplayToken && state.autoplayRunning);
      };
      utterance.onend = () => done(true);
      utterance.onerror = () => done(true);
      window.speechSynthesis.speak(utterance);
    });
  }

  function waitMsAsync(ms, token) {
    return new Promise((resolve) => {
      clearTimeout(state.autoplayTimer);
      state.autoplayTimer = setTimeout(() => {
        resolve(token === state.autoplayToken && state.autoplayRunning);
      }, ms);
    });
  }

  async function startAutoplayGroup() {
    if (!state.currentLang) return;
    if (!('speechSynthesis' in window)) {
      showToast('当前浏览器不支持语音连播');
      return;
    }
    const { pageItems } = getPagedPhrases();
    if (pageItems.length === 0) {
      showToast('当前没有可播放的词组');
      return;
    }

    state.autoplayRunning = true;
    state.autoplayToken += 1;
    const token = state.autoplayToken;
    showToast(`开始连播本组 ${pageItems.length} 个词组（词组 → 停顿跟读 → 地道例句）`);

    for (let i = 0; i < pageItems.length; i++) {
      if (token !== state.autoplayToken || !state.autoplayRunning) return;
      const item = pageItems[i];
      state.autoplayCurrentId = item.id;
      updateAutoplayButton(i, pageItems.length);
      highlightAutoplayCard(item.id);

      // 1. 读词组 -> 停顿 1.4 秒留给用户跟读
      const ok1 = await speakOnceAsync(item.phrase, token);
      if (!ok1) return;
      const ok2 = await waitMsAsync(1400, token);
      if (!ok2) return;

      // 2. 读地道替换句 -> 停顿 2.2 秒留给用户消化复述
      const ok3 = await speakOnceAsync(item.native, token);
      if (!ok3) return;
      const ok4 = await waitMsAsync(2200, token);
      if (!ok4) return;
    }

    if (token === state.autoplayToken) {
      stopAutoplay(true);
      showToast('本组连播已完成！可以切到下一组继续磨耳朵');
    }
  }

  function highlightAutoplayCard(phraseId) {
    phraseGridEl.querySelectorAll('.card.is-autoplaying').forEach((el) => {
      el.classList.remove('is-autoplaying');
    });
    const target = phraseGridEl.querySelector(`.card[data-id="${phraseId}"]`);
    if (target) {
      target.classList.add('is-autoplaying');
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  // ==================== 跟读录音对比 + AI 原声发音分析 ====================
  function pickAudioMimeType() {
    if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
      return '';
    }
    const preferred = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4',
      'audio/ogg;codecs=opus'
    ];
    return preferred.find((m) => MediaRecorder.isTypeSupported(m)) || '';
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = String(reader.result || '');
        const idx = result.indexOf(',');
        resolve(idx >= 0 ? result.slice(idx + 1) : result);
      };
      reader.onerror = () => reject(new Error('读取录音数据失败'));
      reader.readAsDataURL(blob);
    });
  }

  async function toggleRecording(phraseId) {
    if (state.autoplayRunning) stopAutoplay(false);
    const recKey = `${state.currentLang}:${phraseId}`;
    if (state.recordingKey === recKey) {
      stopRecording();
      return;
    }
    if (state.recordingKey !== null) {
      stopRecording();
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
      showToast('当前环境不支持录音，请在 Edge/Chrome/Safari 的 HTTPS 或本地地址下打开');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      state.mediaStream = stream;
      state.audioChunks = [];
      const chosenMime = pickAudioMimeType();
      const recorder = chosenMime
        ? new MediaRecorder(stream, { mimeType: chosenMime, audioBitsPerSecond: 32000 })
        : new MediaRecorder(stream);
      state.mediaRecorder = recorder;
      state.recordingKey = recKey;

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) state.audioChunks.push(e.data);
      };

      recorder.onstop = () => {
        clearTimeout(state.recordStopTimer);
        state.recordStopTimer = null;
        const mimeType = recorder.mimeType || chosenMime || 'audio/webm';
        const blob = new Blob(state.audioChunks, { type: mimeType });
        const prev = state.recordings.get(recKey);
        if (prev && prev.url) URL.revokeObjectURL(prev.url);
        const url = URL.createObjectURL(blob);
        state.recordings.set(recKey, { url, blob, mimeType });
        state.aiResults.delete(recKey);
        if (state.mediaStream) {
          state.mediaStream.getTracks().forEach((t) => t.stop());
          state.mediaStream = null;
        }
        state.recordingKey = null;
        if (state.currentLang) renderCards();
        showToast('录音完成：可点“回放对比”或“AI 发音分析”');
      };

      recorder.start();
      clearTimeout(state.recordStopTimer);
      state.recordStopTimer = setTimeout(() => {
        if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
          stopRecording();
          showToast('已达到单次 15 秒上限，自动停止录音');
        }
      }, MAX_RECORD_MS);
      renderCards();
    } catch {
      state.recordingKey = null;
      showToast('未获得麦克风权限，无法录音（不影响正常听发音和自测）');
    }
  }

  function stopRecording() {
    clearTimeout(state.recordStopTimer);
    state.recordStopTimer = null;
    if (state.mediaRecorder && state.mediaRecorder.state !== 'inactive') {
      state.mediaRecorder.stop();
    }
  }

  function playRecording(phraseId) {
    if (state.autoplayRunning) stopAutoplay(false);
    const rec = state.recordings.get(`${state.currentLang}:${phraseId}`);
    if (!rec) return;
    const audio = new Audio(rec.url);
    audio.play().catch(() => showToast('回放失败，请重新录制'));
  }

  function clearRecording(phraseId) {
    const recKey = `${state.currentLang}:${phraseId}`;
    const rec = state.recordings.get(recKey);
    if (rec && rec.url) URL.revokeObjectURL(rec.url);
    state.recordings.delete(recKey);
    state.aiResults.delete(recKey);
    renderCards();
  }

  async function analyzeRecording(phraseId) {
    const lang = state.currentLang;
    if (!lang) return;
    const recKey = `${lang}:${phraseId}`;
    const rec = state.recordings.get(recKey);
    if (!rec || !rec.blob) {
      showToast('请先录制你的发音');
      return;
    }
    if (!AI_EVAL_ENDPOINT) {
      showToast('AI 发音分析服务尚未连接');
      return;
    }

    const pack = PACKS[lang];
    const item = pack.phrases.find((p) => p.id === phraseId);
    if (!item) return;

    state.aiResults.set(recKey, { loading: true, data: null, error: null });
    renderCards();

    const aiLang = pack.evalLang || (lang === 'en' ? 'en' : 'pt');
    try {
      const audioBase64 = await blobToBase64(rec.blob);
      const res = await fetch(AI_EVAL_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioBase64,
          mimeType: rec.mimeType,
          lang: aiLang,
          accent: accentByLang[lang],
          phrase: item.phrase,
          nativeSentence: item.native,
          examples: item.examples.map((ex) => ex.text)
        })
      });

      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.ok || !body.result) {
        throw new Error(body.error || `分析失败（状态码 ${res.status}）`);
      }

      state.aiResults.set(recKey, { loading: false, data: body.result, error: null });
    } catch (err) {
      const message = err instanceof Error ? err.message : '网络异常，请稍后再试';
      state.aiResults.set(recKey, { loading: false, data: null, error: message });
    }
    if (state.currentLang === lang) renderCards();
  }

  // ==================== 筛选、分组与渲染 ====================
  function renderAccentButtons() {
    const pack = PACKS[state.currentLang];
    const currentAccent = accentByLang[state.currentLang];
    accentGroupEl.innerHTML = pack.accents
      .map(
        (acc) => `
        <button
          type="button"
          class="seg-btn ${acc.code === currentAccent ? 'is-active' : ''}"
          data-accent="${acc.code}"
        >${acc.label}</button>
      `
      )
      .join('');
  }

  function getPackTiers(pack) {
    if (Array.isArray(pack.tiers) && pack.tiers.length > 0) return pack.tiers;
    return [
      { id: 'all', label: '全部', desc: '已按频率从高到低排序：第 1–10 组为万能高频，第 11–20 组为场景实用' },
      { id: 'core', label: '万能高频', badgeStyle: 'core', desc: '万能高频：不挑场合、每天听播客与日常聊天反复出现，建议优先吃透' },
      { id: 'scene', label: '场景实用', badgeStyle: 'scene', desc: '场景实用：点餐、租房、看病、办事、开会遇到才用，按场景随时查阅即可' }
    ];
  }

  function renderTierButtons() {
    const pack = PACKS[state.currentLang];
    const tiers = getPackTiers(pack);
    tierGroupEl.innerHTML = tiers
      .map((t) => {
        const count =
          t.id === 'all'
            ? pack.phrases.length
            : pack.phrases.filter((p) => p.tier === t.id).length;
        const active = t.id === state.tier ? 'is-active' : '';
        return `<button type="button" class="seg-btn ${active}" data-tier="${t.id}">${escapeHtml(t.label)} ${count}</button>`;
      })
      .join('');
    const currentMeta = tiers.find((t) => t.id === state.tier) || tiers[0];
    tierDescEl.textContent = currentMeta.desc || '';
  }

  function renderSceneTabs() {
    const pack = PACKS[state.currentLang];
    const baseList =
      state.tier === 'all'
        ? pack.phrases
        : pack.phrases.filter((p) => p.tier === state.tier);
    const counts = new Map();
    counts.set('all', baseList.length);
    for (const item of baseList) {
      counts.set(item.scene, (counts.get(item.scene) || 0) + 1);
    }

    sceneTabsEl.innerHTML = pack.scenes
      .map((scene) => {
        const active = state.scene === scene.id ? 'is-active' : '';
        const count = counts.get(scene.id) || 0;
        return `
          <button
            type="button"
            class="scene-tab ${active}"
            role="tab"
            aria-selected="${state.scene === scene.id}"
            data-scene="${scene.id}"
          >
            <span>${scene.label}</span>
            <span class="scene-count">${count}</span>
          </button>
        `;
      })
      .join('');
  }

  function getFilteredPhrases() {
    const pack = PACKS[state.currentLang];
    const masteredSet = masteredByLang[state.currentLang];
    const keyword = normalizeText(state.search.trim());

    return pack.phrases.filter((item) => {
      if (state.tier !== 'all' && item.tier !== state.tier) return false;
      if (state.scene !== 'all' && item.scene !== state.scene) return false;
      if (state.onlyUnmastered && masteredSet.has(item.id)) return false;
      if (!keyword) return true;
      const hay = normalizeText(
        [
          item.phrase,
          item.meaning,
          item.literal,
          item.native,
          item.tip,
          ...item.examples.flatMap((ex) => [ex.text, ex.zh])
        ].join(' ')
      );
      return hay.includes(keyword);
    });
  }

  function getPagedPhrases() {
    const all = getFilteredPhrases();
    const totalGroups = Math.max(1, Math.ceil(all.length / GROUP_SIZE));
    if (state.groupIndex >= totalGroups) {
      state.groupIndex = Math.max(0, totalGroups - 1);
    }
    const start = state.groupIndex * GROUP_SIZE;
    const end = Math.min(all.length, start + GROUP_SIZE);
    return {
      all,
      totalGroups,
      start,
      end,
      pageItems: all.slice(start, end)
    };
  }

  function renderGroupBar(total, totalGroups) {
    if (total <= GROUP_SIZE) {
      groupBarEl.hidden = true;
      groupBarEl.innerHTML = '';
      pagerFooterEl.hidden = true;
      return;
    }

    groupBarEl.hidden = false;
    groupBarEl.innerHTML = Array.from({ length: totalGroups }, (_, idx) => {
      const from = idx * GROUP_SIZE + 1;
      const to = Math.min(total, (idx + 1) * GROUP_SIZE);
      const active = idx === state.groupIndex ? 'is-active' : '';
      return `<button type="button" class="group-pill ${active}" data-group="${idx}">第 ${idx + 1} 组 (${from}-${to})</button>`;
    }).join('');

    pagerFooterEl.hidden = false;
    pagerInfoEl.textContent = `第 ${state.groupIndex + 1} / ${totalGroups} 组`;
    prevGroupBtn.disabled = state.groupIndex <= 0;
    nextGroupBtn.disabled = state.groupIndex >= totalGroups - 1;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  const SPEAKER_SVG = `
    <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
      <path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>
      <path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path>
    </svg>
  `;

  const CHECK_SVG = `
    <svg class="icon" style="width:14px;height:14px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="20 6 9 17 4 12"></polyline>
    </svg>
  `;

  function renderCards() {
    const pack = PACKS[state.currentLang];
    const masteredSet = masteredByLang[state.currentLang];
    const sceneLabelMap = new Map(pack.scenes.map((s) => [s.id, s.label]));
    const { all, totalGroups, start, end, pageItems } = getPagedPhrases();
    const padLen = pack.phrases.length >= 100 ? 3 : 2;

    masteredCountEl.textContent = String(masteredSet.size);
    renderGroupBar(all.length, totalGroups);

    if (all.length === 0) {
      resultSummaryEl.textContent = '当前显示 0 个词组';
      phraseGridEl.innerHTML = '';
      emptyStateEl.hidden = false;
      return;
    }

    emptyStateEl.hidden = true;
    resultSummaryEl.textContent =
      totalGroups > 1
        ? `共 ${all.length} 个词组 · 当前第 ${state.groupIndex + 1} 组（第 ${start + 1}–${end} 条）`
        : `当前显示 ${all.length} 个词组`;

    phraseGridEl.innerHTML = pageItems
      .map((item) => {
        const isMastered = masteredSet.has(item.id);
        const isRevealed = state.revealedIds.has(item.id);
        const isQuizHidden = state.studyMode === 'quiz' && !isRevealed;
        const isBlindHidden = state.studyMode === 'blind' && !isRevealed;
        const isAutoplaying = state.autoplayCurrentId === item.id;
        const recKey = `${state.currentLang}:${item.id}`;
        const isRecording = state.recordingKey === recKey;
        const hasRec = state.recordings.has(recKey);
        const aiState = state.aiResults.get(recKey);
        const isAnalyzing = Boolean(aiState && aiState.loading);
        const displayIndex = item.rank || item.id;
        const indexText = String(displayIndex).padStart(padLen, '0');
        const sceneName = sceneLabelMap.get(item.scene) || '';
        const tierMeta = getPackTiers(pack).find((t) => t.id === item.tier);
        const tierBadgeHtml = tierMeta
          ? `<span class="tier-pill ${tierMeta.badgeStyle === 'scene' ? 'tier-pill-scene' : 'tier-pill-core'}">${escapeHtml(tierMeta.label)}</span>`
          : '';
        const isCustomerDialog = Boolean(pack.literalSpeakable);

        let aiFeedbackHtml = '';
        if (aiState && !aiState.loading) {
          if (aiState.error) {
            aiFeedbackHtml = `
              <div class="ai-feedback">
                <p class="ai-error">${escapeHtml(aiState.error)}</p>
              </div>
            `;
          } else if (aiState.data) {
            const d = aiState.data;
            const statusClass =
              d.understood === '完全能听懂'
                ? 'ai-status-good'
                : d.understood === '基本能听懂'
                  ? 'ai-status-ok'
                  : 'ai-status-warn';
            const issuesHtml =
              d.issues && d.issues.length > 0
                ? `<ul class="ai-issues">${d.issues.map((it) => `<li>${escapeHtml(it)}</li>`).join('')}</ul>`
                : '';
            aiFeedbackHtml = `
              <div class="ai-feedback" aria-label="AI 发音分析结果">
                <div class="ai-feedback-head">
                  <span class="ai-status-pill ${statusClass}">${escapeHtml(d.understood)}</span>
                  <span class="ai-score">${escapeHtml(d.score)}<span class="ai-score-unit">/100</span></span>
                </div>
                ${d.heard ? `<p class="ai-row"><strong>AI 听到：</strong><span class="ai-heard">${escapeHtml(d.heard)}</span></p>` : ''}
                ${d.strength ? `<p class="ai-row"><strong>做得好：</strong>${escapeHtml(d.strength)}</p>` : ''}
                ${issuesHtml}
                ${d.tip ? `<p class="ai-row"><strong>改进建议：</strong>${escapeHtml(d.tip)}</p>` : ''}
              </div>
            `;
          }
        }

        const examplesHtml = item.examples
          .map(
            (ex) => `
              <div class="example-item">
                <button
                  type="button"
                  class="speak-btn speak-btn-sm"
                  data-speak="${escapeHtml(ex.text)}"
                  aria-label="朗读例句"
                  title="点击朗读例句"
                >${SPEAKER_SVG}</button>
                <div class="example-copy">
                  <p class="example-target quiz-secret">${escapeHtml(ex.text)}</p>
                  <p class="example-zh blind-secret">${escapeHtml(ex.zh)}</p>
                </div>
              </div>
            `
          )
          .join('');

        const modeClass = isBlindHidden
          ? 'is-blind-hidden'
          : isQuizHidden
            ? 'is-quiz-hidden'
            : '';

        const revealButtonLabel =
          state.studyMode === 'blind'
            ? isBlindHidden
              ? '揭晓原文与翻译'
              : '重新盲听遮挡'
            : isQuizHidden
              ? pack.revealLabel
              : '重新遮挡';

        return `
          <article class="card ${isMastered ? 'is-mastered' : ''} ${modeClass} ${isAutoplaying ? 'is-autoplaying' : ''}" data-id="${item.id}">
            <div class="card-top">
              <div class="card-meta">
                ${tierBadgeHtml}
                <span class="scene-pill">${escapeHtml(sceneName)}</span>
                <span class="card-index">#${indexText}</span>
              </div>
              <button
                type="button"
                class="master-btn ${isMastered ? 'is-done' : ''}"
                data-action="toggle-master"
                data-id="${item.id}"
                aria-pressed="${isMastered}"
              >
                ${isMastered ? CHECK_SVG : ''}
                <span>${isMastered ? '已掌握' : '标记掌握'}</span>
              </button>
            </div>

            ${isBlindHidden ? '<p class="blind-hint">盲听中：先点右侧或下方喇叭纯听，猜出意思再点底部揭晓</p>' : ''}

            <div class="phrase-head">
              <div>
                <h2 class="phrase-title quiz-secret">${escapeHtml(item.phrase)}</h2>
                <p class="phrase-meaning blind-secret">${escapeHtml(item.meaning)}</p>
              </div>
              <button
                type="button"
                class="speak-btn"
                data-speak="${escapeHtml(item.phrase)}"
                aria-label="朗读词组 ${escapeHtml(item.phrase)}"
                title="听词组发音"
              >${SPEAKER_SVG}</button>
            </div>

            <div class="compare-box">
              <div class="compare-row">
                <div class="compare-main">
                  <span class="tag tag-literal">${escapeHtml(pack.literalLabel)}</span>
                  <p class="${isCustomerDialog ? 'compare-text-customer' : 'compare-text-literal'} blind-secret">${escapeHtml(item.literal)}</p>
                </div>
                ${
                  isCustomerDialog
                    ? `<button
                        type="button"
                        class="speak-btn speak-btn-sm"
                        data-speak="${escapeHtml(item.literal)}"
                        aria-label="朗读顾客常问句"
                        title="听顾客常问句发音（练听力）"
                      >${SPEAKER_SVG}</button>`
                    : ''
                }
              </div>
              <div class="compare-row">
                <div class="compare-main">
                  <span class="tag tag-native">${escapeHtml(pack.nativeLabel)}</span>
                  <p class="compare-text-native quiz-secret">${escapeHtml(item.native)}</p>
                  ${item.nativeZh ? `<p class="compare-text-native-zh blind-secret">${escapeHtml(item.nativeZh)}</p>` : ''}
                </div>
                <button
                  type="button"
                  class="speak-btn speak-btn-sm"
                  data-speak="${escapeHtml(item.native)}"
                  aria-label="朗读地道替换句"
                  title="听地道替换句发音"
                >${SPEAKER_SVG}</button>
              </div>
            </div>

            <div class="examples">${examplesHtml}</div>

            <div class="card-foot">
              <p class="tip-text blind-secret">${escapeHtml(item.tip)}</p>
              <div class="practice-bar">
                <div class="practice-left">
                  <button
                    type="button"
                    class="rec-btn ${isRecording ? 'is-recording' : ''}"
                    data-action="toggle-rec"
                    data-id="${item.id}"
                  >
                    <span class="rec-dot"></span>
                    <span>${isRecording ? '停止录音' : '跟读录音'}</span>
                  </button>
                  ${
                    hasRec
                      ? `<span class="playback-wrap">
                          <button type="button" class="play-rec-btn" data-action="play-rec" data-id="${item.id}">回放对比</button>
                          <button type="button" class="analyze-btn" data-action="analyze-rec" data-id="${item.id}" ${isAnalyzing ? 'disabled' : ''}>${isAnalyzing ? 'AI 分析中…' : 'AI 发音分析'}</button>
                          <button type="button" class="clear-rec-btn" data-action="clear-rec" data-id="${item.id}">清除</button>
                        </span>`
                      : ''
                  }
                </div>
                ${
                  state.studyMode !== 'normal'
                    ? `<button type="button" class="reveal-btn" data-action="toggle-reveal" data-id="${item.id}">
                        ${escapeHtml(revealButtonLabel)}
                      </button>`
                    : ''
                }
              </div>
              ${aiFeedbackHtml}
            </div>
          </article>
        `;
      })
      .join('');
  }

  // ==================== 事件绑定 ====================
  document.querySelectorAll('[data-enter-lang]').forEach((btn) => {
    btn.addEventListener('click', () => openLanguage(btn.dataset.enterLang));
  });

  document.querySelectorAll('[data-switch-lang]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.switchLang;
      if (target !== state.currentLang) openLanguage(target);
    });
  });

  backHomeBtn.addEventListener('click', () => openHome());
  window.addEventListener('hashchange', syncFromHash);

  tierGroupEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tier]');
    if (!btn || !state.currentLang) return;
    stopAutoplay(false);
    state.tier = btn.dataset.tier;
    state.groupIndex = 0;
    renderTierButtons();
    renderSceneTabs();
    renderCards();
  });

  sceneTabsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('.scene-tab');
    if (!btn) return;
    stopAutoplay(false);
    state.scene = btn.dataset.scene;
    state.groupIndex = 0;
    renderSceneTabs();
    renderCards();
  });

  groupBarEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-group]');
    if (!btn) return;
    stopAutoplay(false);
    state.groupIndex = Number(btn.dataset.group);
    renderCards();
  });

  prevGroupBtn.addEventListener('click', () => {
    if (state.groupIndex <= 0) return;
    stopAutoplay(false);
    state.groupIndex -= 1;
    renderCards();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  nextGroupBtn.addEventListener('click', () => {
    stopAutoplay(false);
    state.groupIndex += 1;
    renderCards();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  searchInputEl.addEventListener('input', (e) => {
    stopAutoplay(false);
    state.search = e.target.value;
    state.groupIndex = 0;
    renderCards();
  });

  accentGroupEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-accent]');
    if (!btn || !state.currentLang) return;
    accentByLang[state.currentLang] = btn.dataset.accent;
    renderAccentButtons();
    updateVoiceInfo();
  });

  document.querySelectorAll('[data-rate]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.rate = Number(btn.dataset.rate);
      document.querySelectorAll('[data-rate]').forEach((b) => {
        const active = b === btn;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', String(active));
      });
      updateVoiceInfo();
    });
  });

  blindToggleEl.addEventListener('click', () => {
    if (!state.currentLang) return;
    state.studyMode = state.studyMode === 'blind' ? 'normal' : 'blind';
    state.revealedIds.clear();
    updateModeButtons();
    renderCards();
    if (state.studyMode === 'blind') {
      showToast('已开启盲听模式：只留喇叭，先纯听猜意思再点「揭晓原文与翻译」');
    }
  });

  quizToggleEl.addEventListener('click', () => {
    if (!state.currentLang) return;
    state.studyMode = state.studyMode === 'quiz' ? 'normal' : 'quiz';
    state.revealedIds.clear();
    updateModeButtons();
    renderCards();
    if (state.studyMode === 'quiz') {
      const pack = PACKS[state.currentLang];
      showToast(`已开启口语自测：看中文先自己开口说，再点「${pack.revealLabel}」`);
    }
  });

  autoplayBtnEl.addEventListener('click', () => {
    if (state.autoplayRunning) {
      stopAutoplay(true);
      showToast('已停止连播');
    } else {
      startAutoplayGroup();
    }
  });

  unmasteredToggleEl.addEventListener('click', () => {
    if (!state.currentLang) return;
    stopAutoplay(false);
    state.onlyUnmastered = !state.onlyUnmastered;
    state.groupIndex = 0;
    unmasteredToggleEl.classList.toggle('is-active', state.onlyUnmastered);
    unmasteredToggleEl.setAttribute('aria-pressed', String(state.onlyUnmastered));
    renderCards();
  });

  resetFiltersBtn.addEventListener('click', () => {
    if (!state.currentLang) return;
    stopAutoplay(false);
    state.tier = 'all';
    state.scene = 'all';
    state.search = '';
    state.groupIndex = 0;
    state.onlyUnmastered = false;
    searchInputEl.value = '';
    unmasteredToggleEl.classList.remove('is-active');
    unmasteredToggleEl.setAttribute('aria-pressed', 'false');
    renderTierButtons();
    renderSceneTabs();
    renderCards();
  });

  phraseGridEl.addEventListener('click', (e) => {
    const speakBtn = e.target.closest('[data-speak]');
    if (speakBtn) {
      speakText(speakBtn.dataset.speak, speakBtn);
      return;
    }

    const actionBtn = e.target.closest('[data-action]');
    if (!actionBtn || !state.currentLang) return;

    const action = actionBtn.dataset.action;
    const id = Number(actionBtn.dataset.id);
    const masteredSet = masteredByLang[state.currentLang];

    if (action === 'toggle-master') {
      if (masteredSet.has(id)) {
        masteredSet.delete(id);
      } else {
        masteredSet.add(id);
      }
      saveMastered(state.currentLang);
      renderCards();
    } else if (action === 'toggle-reveal') {
      if (state.revealedIds.has(id)) {
        state.revealedIds.delete(id);
      } else {
        state.revealedIds.add(id);
      }
      renderCards();
    } else if (action === 'toggle-rec') {
      toggleRecording(id);
    } else if (action === 'play-rec') {
      playRecording(id);
    } else if (action === 'analyze-rec') {
      analyzeRecording(id);
    } else if (action === 'clear-rec') {
      clearRecording(id);
    }
  });

  // ==================== 划词收藏 & 独立「英语 / 葡语生词库」面板 ====================
  function detectSelectionTargetLang(text) {
    if (state.currentLang === 'en') return 'en';
    if (state.currentLang === 'pt' || state.currentLang === 'market') return 'pt';
    // 首页无上下文时，含葡语特有重音字符优先归为葡语
    return /[áàâãéêíóôõúçÁÀÂÃÉÊÍÓÔÕÚÇ]/.test(text) ? 'pt' : 'en';
  }

  function openVocabDrawer(targetLang) {
    hideSelectionMenus();
    if (targetLang === 'en' || targetLang === 'pt') {
      state.vocabLang = targetLang;
    } else if (state.currentLang === 'en') {
      state.vocabLang = 'en';
    } else if (state.currentLang === 'pt' || state.currentLang === 'market') {
      state.vocabLang = 'pt';
    }
    state.vocabOpen = true;
    vocabBackdrop.hidden = false;
    vocabDrawer.hidden = false;
    renderVocabDrawer();
  }

  function closeVocabDrawer() {
    state.vocabOpen = false;
    vocabBackdrop.hidden = true;
    vocabDrawer.hidden = true;
  }

  function renderVocabDrawer() {
    updateVocabBadges();
    const lang = state.vocabLang;
    const isPt = lang === 'pt';
    const list = vocabByLang[lang];

    vocabDrawerBadge.textContent = isPt ? 'VOCABULARY · PORTUGUÊS PT' : 'VOCABULARY · ENGLISH';
    vocabDrawerTitle.textContent = isPt ? '葡语生词库' : '英语生词库';
    vocabInput.placeholder = isPt
      ? '输入葡语单词、短语或句子（欧葡）…'
      : '输入英文单词、短语或句子…';
    vocabFormHint.textContent = isPt
      ? '当前仅存入「葡语生词库」（欧葡 PT），与英语完全分开'
      : '当前仅存入「英语生词库」，与葡语完全分开';
    vocabEmptyTitleEl.textContent = isPt ? '葡语生词库还是空的' : '英语生词库还是空的';
    vocabEmptyDescEl.textContent = isPt
      ? '在葡语或超市实战页面划选任意葡语词句，或在上方输入框手动添加，Gemini 会自动生成中文翻译与地道欧葡例句。'
      : '在英语页面划选任意英文单词或句子，或在上方输入框手动添加，Gemini 会自动生成中文翻译与地道英语例句。';

    const tabLabels = {
      en: `英语生词库 ${vocabByLang.en.length}`,
      pt: `葡语生词库 ${vocabByLang.pt.length}`
    };
    vocabTabGroup.querySelectorAll('[data-vocab-tab]').forEach((btn) => {
      const t = btn.dataset.vocabTab;
      const active = t === lang;
      btn.textContent = tabLabels[t] || t;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });

    if (list.length === 0) {
      vocabListEl.innerHTML = '';
      vocabEmptyEl.hidden = false;
      return;
    }
    vocabEmptyEl.hidden = true;

    const speakAccent = isPt ? 'pt-PT' : 'en-US';
    const langTag = isPt
      ? '<span class="vocab-lang-tag vocab-lang-pt">欧葡 PT</span>'
      : '<span class="vocab-lang-tag vocab-lang-en">英语 EN</span>';

    vocabListEl.innerHTML = list
      .map((item) => {
        let bodyHtml = '';
        if (item.loading) {
          bodyHtml = '<p class="vocab-loading">Gemini 正在解析中文翻译与地道例句…</p>';
        } else if (item.error) {
          bodyHtml = `
            <p class="ai-error">${escapeHtml(item.error)}</p>
            <button type="button" class="reveal-btn" data-vocab-action="retry" data-vocab-id="${escapeHtml(item.id)}">重新解析</button>
          `;
        } else {
          const examplesHtml = (item.examples || [])
            .map(
              (ex) => `
              <div class="example-item">
                <button
                  type="button"
                  class="speak-btn speak-btn-sm"
                  data-vocab-speak="${escapeHtml(ex.text)}"
                  data-vocab-accent="${speakAccent}"
                  aria-label="朗读例句"
                  title="点击朗读外语例句"
                >${SPEAKER_SVG}</button>
                <div class="example-copy">
                  <p class="example-target">${escapeHtml(ex.text)}</p>
                  <p class="example-zh">${escapeHtml(ex.zh)}</p>
                </div>
              </div>
            `
            )
            .join('');

          bodyHtml = `
            ${item.translation ? `<p class="vocab-translation">${escapeHtml(item.translation)}</p>` : ''}
            ${examplesHtml ? `<div class="vocab-examples">${examplesHtml}</div>` : ''}
            ${item.tip ? `<p class="tip-text">${escapeHtml(item.tip)}</p>` : ''}
          `;
        }

        return `
          <article class="vocab-card" data-vocab-id="${escapeHtml(item.id)}">
            <div class="vocab-card-top">
              <div class="vocab-badges">
                ${langTag}
                ${item.partOfSpeech ? `<span class="vocab-pos">${escapeHtml(item.partOfSpeech)}</span>` : ''}
              </div>
              <button type="button" class="vocab-delete-btn" data-vocab-action="delete" data-vocab-id="${escapeHtml(item.id)}">删除</button>
            </div>

            <div class="vocab-term-row">
              <h3 class="vocab-term">${escapeHtml(item.term)}</h3>
              <button
                type="button"
                class="speak-btn speak-btn-sm"
                data-vocab-speak="${escapeHtml(item.term)}"
                data-vocab-accent="${speakAccent}"
                aria-label="朗读 ${escapeHtml(item.term)}"
                title="听地道发音"
              >${SPEAKER_SVG}</button>
            </div>

            ${bodyHtml}
          </article>
        `;
      })
      .join('');
  }

  async function lookupVocabItem(entryId, term, lang) {
    try {
      const res = await fetch(AI_LOOKUP_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ term, lang })
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.ok || !body.result) {
        throw new Error(body.error || `解析失败（状态码 ${res.status}）`);
      }
      const target = vocabByLang[lang].find((x) => x.id === entryId);
      if (!target) return;
      target.loading = false;
      target.error = null;
      target.lang = lang;
      target.translation = body.result.translation || '';
      target.partOfSpeech = body.result.partOfSpeech || '';
      target.examples = Array.isArray(body.result.examples) ? body.result.examples : [];
      target.tip = body.result.tip || '';
      saveVocab(lang);
      if (state.vocabOpen && state.vocabLang === lang) renderVocabDrawer();
    } catch (err) {
      const target = vocabByLang[lang].find((x) => x.id === entryId);
      if (!target) return;
      target.loading = false;
      target.error = err instanceof Error ? err.message : '网络异常，请点击重新解析';
      saveVocab(lang);
      if (state.vocabOpen && state.vocabLang === lang) renderVocabDrawer();
    }
  }

  function addVocabItem(rawText, explicitLang) {
    const term = String(rawText || '').trim().replace(/\s+/g, ' ');
    if (!term) return;
    if (term.length > 240) {
      showToast('选中内容过长，请控制在 240 个字符以内');
      return;
    }

    const lang = explicitLang === 'pt' ? 'pt' : 'en';
    const list = vocabByLang[lang];
    const norm = term.toLowerCase();
    const existingIdx = list.findIndex((x) => x.term.toLowerCase() === norm);
    if (existingIdx >= 0) {
      const [existing] = list.splice(existingIdx, 1);
      list.unshift(existing);
      saveVocab(lang);
      openVocabDrawer(lang);
      showToast(`该词条已在${lang === 'pt' ? '葡语' : '英语'}生词库中，已为你置顶`);
      return;
    }

    const entry = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      term,
      lang,
      loading: true,
      error: null,
      translation: '',
      partOfSpeech: '',
      examples: [],
      tip: '',
      createdAt: Date.now()
    };

    list.unshift(entry);
    saveVocab(lang);
    openVocabDrawer(lang);
    lookupVocabItem(entry.id, term, lang);
  }

  function getValidSelectedText() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return null;
    const text = sel.toString().trim().replace(/\s+/g, ' ');
    if (!text || text.length > 200 || !/[A-Za-zÀ-ÿ]/.test(text)) return null;

    const anchorEl = sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement);
    if (!anchorEl) return null;
    if (anchorEl.closest('input, textarea, #vocabDrawer, #selectionFloatBtn, #selectionContextMenu')) {
      return null;
    }
    const range = sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
    const rect = range ? range.getBoundingClientRect() : null;
    return { text, rect };
  }

  function hideSelectionMenus() {
    selectionFloatBtn.hidden = true;
    selectionContextMenu.hidden = true;
  }

  function showFloatButtonForSelection() {
    const info = getValidSelectedText();
    if (!info || !info.rect || (info.rect.width === 0 && info.rect.height === 0)) {
      selectionFloatBtn.hidden = true;
      return;
    }
    const lang = detectSelectionTargetLang(info.text);
    state.pendingSelectionText = info.text;
    state.pendingSelectionLang = lang;
    selectionFloatBtn.textContent = lang === 'pt' ? '+ 加入葡语生词库' : '+ 加入英语生词库';
    const top = Math.max(12, info.rect.top - 42);
    const left = Math.min(window.innerWidth - 156, Math.max(12, info.rect.left + info.rect.width / 2 - 68));
    selectionFloatBtn.style.top = `${top}px`;
    selectionFloatBtn.style.left = `${left}px`;
    selectionFloatBtn.hidden = false;
  }

  document.querySelectorAll('[data-open-vocab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.openVocab;
      openVocabDrawer(target === 'en' || target === 'pt' ? target : undefined);
    });
  });

  closeVocabBtn.addEventListener('click', closeVocabDrawer);
  vocabBackdrop.addEventListener('click', closeVocabDrawer);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideSelectionMenus();
      if (state.vocabOpen) closeVocabDrawer();
    }
  });

  document.addEventListener('mouseup', () => {
    setTimeout(showFloatButtonForSelection, 10);
  });

  document.addEventListener('keyup', (e) => {
    if (e.shiftKey) setTimeout(showFloatButtonForSelection, 10);
  });

  document.addEventListener('scroll', hideSelectionMenus, { passive: true });

  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest('#selectionFloatBtn, #selectionContextMenu')) {
      selectionContextMenu.hidden = true;
    }
  });

  document.addEventListener('contextmenu', (e) => {
    const info = getValidSelectedText();
    if (!info) {
      selectionContextMenu.hidden = true;
      return;
    }
    e.preventDefault();
    const lang = detectSelectionTargetLang(info.text);
    state.pendingSelectionText = info.text;
    state.pendingSelectionLang = lang;
    contextAddLabel.textContent = lang === 'pt' ? '+ 加入葡语生词库' : '+ 加入英语生词库';
    contextSelectionPreview.textContent = info.text;
    const left = Math.min(window.innerWidth - 240, Math.max(8, e.clientX));
    const top = Math.min(window.innerHeight - 56, Math.max(8, e.clientY));
    selectionContextMenu.style.left = `${left}px`;
    selectionContextMenu.style.top = `${top}px`;
    selectionContextMenu.hidden = false;
    selectionFloatBtn.hidden = true;
  });

  selectionFloatBtn.addEventListener('click', () => {
    const text = state.pendingSelectionText;
    const lang = state.pendingSelectionLang;
    hideSelectionMenus();
    window.getSelection()?.removeAllRanges();
    addVocabItem(text, lang);
  });

  contextAddVocabBtn.addEventListener('click', () => {
    const text = state.pendingSelectionText;
    const lang = state.pendingSelectionLang;
    hideSelectionMenus();
    window.getSelection()?.removeAllRanges();
    addVocabItem(text, lang);
  });

  vocabAddForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = vocabInput.value.trim();
    if (!val) return;
    vocabInput.value = '';
    addVocabItem(val, state.vocabLang);
  });

  vocabTabGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-vocab-tab]');
    if (!btn) return;
    const targetLang = btn.dataset.vocabTab;
    if (targetLang === 'en' || targetLang === 'pt') {
      state.vocabLang = targetLang;
      renderVocabDrawer();
    }
  });

  vocabListEl.addEventListener('click', (e) => {
    const speakBtn = e.target.closest('[data-vocab-speak]');
    if (speakBtn) {
      speakText(speakBtn.dataset.vocabSpeak, speakBtn, speakBtn.dataset.vocabAccent);
      return;
    }

    const actionBtn = e.target.closest('[data-vocab-action]');
    if (!actionBtn) return;
    const action = actionBtn.dataset.vocabAction;
    const id = actionBtn.dataset.vocabId;
    const lang = state.vocabLang;
    const list = vocabByLang[lang];
    const idx = list.findIndex((x) => x.id === id);
    if (idx < 0) return;

    if (action === 'delete') {
      list.splice(idx, 1);
      saveVocab(lang);
      renderVocabDrawer();
    } else if (action === 'retry') {
      const target = list[idx];
      target.loading = true;
      target.error = null;
      renderVocabDrawer();
      lookupVocabItem(target.id, target.term, lang);
    }
  });

  // 初始化
  updateVocabBadges();
  if ('speechSynthesis' in window) {
    loadVoices();
    window.speechSynthesis.onvoiceschanged = loadVoices;
  }
  syncFromHash();
})();
