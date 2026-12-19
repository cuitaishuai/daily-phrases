(function () {
  const PACKS = window.PHRASE_PACKS || {};
  // Cloudflare Worker AI 原声发音分析接口地址（密钥托管于 Cloudflare Secret）
  const AI_EVAL_ENDPOINT = 'https://daily-phrases-api.cuitaishuai.workers.dev/api/evaluate';
  const MAX_RECORD_MS = 15_000;

  // 每门语言各自独立维护掌握进度
  const masteredByLang = {
    en: loadMastered(PACKS.en.storageKey),
    pt: loadMastered(PACKS.pt.storageKey)
  };

  // 每门语言记住用户偏好的口音
  const accentByLang = {
    en: PACKS.en.accents[0].code,
    pt: PACKS.pt.accents[0].code
  };

  const state = {
    currentLang: null, // null = 首页, 'en' = 英语, 'pt' = 葡语
    scene: 'all',
    search: '',
    rate: 1,
    quizMode: false,
    onlyUnmastered: false,
    revealedIds: new Set(),
    voices: [],
    activeSpeakBtn: null,
    recordings: new Map(), // `${lang}:${id}` -> { url, blob, mimeType }
    aiResults: new Map(), // `${lang}:${id}` -> { loading, data, error }
    recordingKey: null,
    recordStopTimer: null,
    mediaRecorder: null,
    mediaStream: null,
    audioChunks: []
  };

  // DOM 节点
  const homeViewEl = document.getElementById('homeView');
  const studyViewEl = document.getElementById('studyView');
  const homeEnMasteredEl = document.getElementById('homeEnMastered');
  const homePtMasteredEl = document.getElementById('homePtMastered');

  const backHomeBtn = document.getElementById('backHomeBtn');
  const heroBadgeEl = document.getElementById('heroBadge');
  const heroTitleEl = document.getElementById('heroTitle');
  const heroDescEl = document.getElementById('heroDesc');
  const masteredCountEl = document.getElementById('masteredCount');
  const metricTotalEl = document.getElementById('metricTotal');

  const sceneTabsEl = document.getElementById('sceneTabs');
  const searchInputEl = document.getElementById('searchInput');
  const accentGroupEl = document.getElementById('accentGroup');
  const quizToggleEl = document.getElementById('quizToggle');
  const unmasteredToggleEl = document.getElementById('unmasteredToggle');
  const phraseGridEl = document.getElementById('phraseGrid');
  const emptyStateEl = document.getElementById('emptyState');
  const resetFiltersBtn = document.getElementById('resetFiltersBtn');
  const resultSummaryEl = document.getElementById('resultSummary');
  const voiceInfoEl = document.getElementById('voiceInfo');
  const footerTipEl = document.getElementById('footerTip');
  const toastEl = document.getElementById('toast');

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

  function stopAudioAndRecording() {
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
  }

  function openHome(updateHash = true) {
    stopAudioAndRecording();
    state.currentLang = null;
    document.body.dataset.theme = 'home';
    document.title = '日常高频词组 · 英语 & 葡萄牙语';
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
    state.scene = 'all';
    state.search = '';
    state.quizMode = false;
    state.onlyUnmastered = false;
    state.revealedIds.clear();

    document.body.dataset.theme = pack.theme;
    document.title = `${pack.name} · 日常高频词组`;

    homeViewEl.hidden = true;
    studyViewEl.hidden = false;

    // 同步顶部信息与控件
    heroBadgeEl.textContent = pack.badge;
    heroTitleEl.textContent = pack.name;
    heroDescEl.textContent = pack.subtitle;
    metricTotalEl.textContent = `/${pack.phrases.length}`;
    searchInputEl.value = '';
    searchInputEl.placeholder = pack.searchPlaceholder;
    footerTipEl.textContent = pack.footerTip;

    quizToggleEl.classList.remove('is-active');
    quizToggleEl.setAttribute('aria-pressed', 'false');
    unmasteredToggleEl.classList.remove('is-active');
    unmasteredToggleEl.setAttribute('aria-pressed', 'false');

    document.querySelectorAll('[data-switch-lang]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.switchLang === lang);
    });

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
    if (hash === 'en' || hash === 'pt') {
      openLanguage(hash, false);
    } else {
      openHome(false);
    }
  }

  // ==================== 语音合成（自动按当前语言选最优声线） ====================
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
    const rateLabel = state.rate === 1 ? '常速' : '0.75x 慢速';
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

  function speakText(text, btnEl) {
    if (!state.currentLang) return;
    if (!('speechSynthesis' in window)) {
      showToast('当前浏览器不支持朗读，请使用 Edge 或 Chrome');
      return;
    }
    window.speechSynthesis.cancel();
    if (state.activeSpeakBtn) {
      state.activeSpeakBtn.classList.remove('is-speaking');
      state.activeSpeakBtn = null;
    }

    const currentAccent = accentByLang[state.currentLang];
    const utterance = new SpeechSynthesisUtterance(text);
    const { voice } = pickBestVoice(currentAccent);
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang;
    } else {
      utterance.lang = currentAccent;
      showToast('当前浏览器未检测到对应语音包，推荐用 Microsoft Edge 打开');
    }
    utterance.rate = state.rate;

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

    try {
      const audioBase64 = await blobToBase64(rec.blob);
      const res = await fetch(AI_EVAL_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioBase64,
          mimeType: rec.mimeType,
          lang,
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

  // ==================== 渲染学习页组件 ====================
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

  function renderSceneTabs() {
    const pack = PACKS[state.currentLang];
    const counts = new Map();
    counts.set('all', pack.phrases.length);
    for (const item of pack.phrases) {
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
    const list = getFilteredPhrases();
    const padLen = pack.phrases.length >= 100 ? 3 : 2;

    masteredCountEl.textContent = String(masteredSet.size);
    resultSummaryEl.textContent = `当前显示 ${list.length} 个词组`;

    if (list.length === 0) {
      phraseGridEl.innerHTML = '';
      emptyStateEl.hidden = false;
      return;
    }
    emptyStateEl.hidden = true;

    phraseGridEl.innerHTML = list
      .map((item) => {
        const isMastered = masteredSet.has(item.id);
        const isQuizHidden = state.quizMode && !state.revealedIds.has(item.id);
        const recKey = `${state.currentLang}:${item.id}`;
        const isRecording = state.recordingKey === recKey;
        const hasRec = state.recordings.has(recKey);
        const aiState = state.aiResults.get(recKey);
        const isAnalyzing = Boolean(aiState && aiState.loading);
        const indexText = String(item.id).padStart(padLen, '0');
        const sceneName = sceneLabelMap.get(item.scene) || '';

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
                  <p class="example-zh">${escapeHtml(ex.zh)}</p>
                </div>
              </div>
            `
          )
          .join('');

        return `
          <article class="card ${isMastered ? 'is-mastered' : ''} ${isQuizHidden ? 'is-quiz-hidden' : ''}" data-id="${item.id}">
            <div class="card-top">
              <div class="card-meta">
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

            <div class="phrase-head">
              <div>
                <h2 class="phrase-title quiz-secret">${escapeHtml(item.phrase)}</h2>
                <p class="phrase-meaning">${escapeHtml(item.meaning)}</p>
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
                  <p class="compare-text-literal">${escapeHtml(item.literal)}</p>
                </div>
              </div>
              <div class="compare-row">
                <div class="compare-main">
                  <span class="tag tag-native">${escapeHtml(pack.nativeLabel)}</span>
                  <p class="compare-text-native quiz-secret">${escapeHtml(item.native)}</p>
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
              <p class="tip-text">${escapeHtml(item.tip)}</p>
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
                  state.quizMode
                    ? `<button type="button" class="reveal-btn" data-action="toggle-reveal" data-id="${item.id}">
                        ${isQuizHidden ? escapeHtml(pack.revealLabel) : '重新遮挡'}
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

  sceneTabsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('.scene-tab');
    if (!btn) return;
    state.scene = btn.dataset.scene;
    renderSceneTabs();
    renderCards();
  });

  searchInputEl.addEventListener('input', (e) => {
    state.search = e.target.value;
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
      document.querySelectorAll('[data-rate]').forEach((b) =>
        b.classList.toggle('is-active', b === btn)
      );
      updateVoiceInfo();
    });
  });

  quizToggleEl.addEventListener('click', () => {
    if (!state.currentLang) return;
    state.quizMode = !state.quizMode;
    state.revealedIds.clear();
    quizToggleEl.classList.toggle('is-active', state.quizMode);
    quizToggleEl.setAttribute('aria-pressed', String(state.quizMode));
    renderCards();
    if (state.quizMode) {
      const pack = PACKS[state.currentLang];
      showToast(`已开启口语自测：先自己开口说出地道表达，再点“${pack.revealLabel}”`);
    }
  });

  unmasteredToggleEl.addEventListener('click', () => {
    if (!state.currentLang) return;
    state.onlyUnmastered = !state.onlyUnmastered;
    unmasteredToggleEl.classList.toggle('is-active', state.onlyUnmastered);
    unmasteredToggleEl.setAttribute('aria-pressed', String(state.onlyUnmastered));
    renderCards();
  });

  resetFiltersBtn.addEventListener('click', () => {
    if (!state.currentLang) return;
    state.scene = 'all';
    state.search = '';
    state.onlyUnmastered = false;
    searchInputEl.value = '';
    unmasteredToggleEl.classList.remove('is-active');
    unmasteredToggleEl.setAttribute('aria-pressed', 'false');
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

  // 初始化
  if ('speechSynthesis' in window) {
    loadVoices();
    window.speechSynthesis.onvoiceschanged = loadVoices;
  }
  syncFromHash();
})();
