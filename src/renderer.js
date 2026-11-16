// ── State ──
const tabs = new Map();
let activeId = null;
let currentMode = 'claude'; // 'claude' | 'codex' | 'shell'
let uiMode = 'simple';      // 'simple' | 'advanced'
const history = [];
let histIdx = 0;
let appSettings = { fontSize: 14, autoSaveInterval: 10, doubleEnterDelay: 500 };
let claudeMdScope = 'project'; // 'project' | 'user'
let agentLayout = 'cols'; // 'cols' | 'rows' | 'grid'

// ── Boot ──
document.addEventListener('DOMContentLoaded', async () => {
  const prefs = await window.api.loadPrefs();
  if (prefs.uiMode) setUiMode(prefs.uiMode);
  if (prefs.lastMode) currentMode = prefs.lastMode;
  // 1.9.0 から新しい会話の既定は「会話タブ」。一度だけ切り替える(その後に本人が選んだものは尊重)
  if (!prefs.chatDefault2611) { currentMode = 'chat'; window.api.savePrefs({ ...prefs, lastMode: 'chat', chatDefault2611: true }); }

  appSettings = await window.api.loadSettings();

  setupListeners();

  // Check if Claude Code CLI is installed
  const cli = await window.api.checkClaudeCli();
  if (!cli.installed) {
    showSetupDialog();
    return;
  }

  // Check if previous session crashed
  const crashed = await window.api.checkCrash();

  // Try to restore saved sessions
  const saved = await window.api.loadSessions();
  if (saved && saved.length > 0) {
    const oldIds = [];
    const activeIdx = prefs.activeTabIndex || 0;
    // 前回見ていたタブだけすぐ起こす。残りは開いた時点で起動する(メモリ節約、10/15)
    // addTab は追加のたびに switchTab を呼ぶので、復元中は switchTab で起こさない
    restoringTabs = true;
    for (let i = 0; i < saved.length; i++) {
      oldIds.push(saved[i].id);
      await restoreTab(saved[i], i !== activeIdx);
    }
    restoringTabs = false;
    const tabIds = [...tabs.keys()];
    if (tabIds.length > 0) {
      const idx = Math.min(activeIdx, tabIds.length - 1);
      switchTab(tabIds[idx]);
    }
    // Save new sessions immediately so new buffer files exist before deleting old ones
    await window.api.saveSessions();
    window.api.cleanupOldBuffers(oldIds);

    await restoreWebTabs();
    // Show restore notification
    const msg = crashed
      ? `${saved.length}個のセッションを復元しました (前回クラッシュ検出)`
      : `${saved.length}個のセッションを復元しました`;
    setStatus('ready', msg);
  } else {
    await newTab(currentMode);
    await restoreWebTabs();
  }

  startAutoSave();
  startTabClassify();
  startWaiting();     // 左の「あなた待ち」・Cmd+K・Dock の数
});

function startAutoSave() {
  setInterval(() => {
    window.api.saveSessions();
    saveTabState();
  }, (appSettings.autoSaveInterval || 10) * 1000);
}

function saveTabState() {
  const tabIds = [...tabs.keys()];
  const idx = tabIds.indexOf(activeId);
  window.api.savePrefs({
    uiMode,
    lastMode: currentMode,
    activeTabIndex: idx >= 0 ? idx : 0,
    chatDefault2611: true,   // prefs は丸ごと上書きされるので、毎回書く
  });
}

// ── Restore a saved session ──
let restoringTabs = false;
async function restoreTab(savedSession, deferred = false) {
  try {
    const hasConvId = !!savedSession.conversationId;
    const session = await window.api.createSession({
      mode: savedSession.mode || 'claude',
      cwd: savedSession.cwd,
      name: savedSession.name,
      restoreFromId: savedSession.id,
      conversationId: savedSession.conversationId || null,
      chat: savedSession.chat || null,
      pdf: savedSession.pdf === true,
      connectors: savedSession.connectors || [],
      deferred,
    });
    if (session.mode === 'chat') { await addChatTab(session, { transcript: true }); return; }
    // Don't replay old buffer — it creates confusing overlap with new session output.
    // Instead show a clean restore marker with context about what was restored.
    const restoreInfo = {
      name: savedSession.name || 'Claude Code',
      cwd: savedSession.cwd || '~',
      conversationId: savedSession.conversationId || null,
      mode: savedSession.mode || 'claude',
      sleeping: !!session.sleeping,
    };
    addTab(session, null, restoreInfo);
  } catch (err) {
    console.error('Session restore failed:', err);
    await newTab(savedSession.mode || currentMode);
  }
}

// ── Helper: get current session ID for a tab element ──
function getTabSessionId(tabEl) {
  return tabEl ? tabEl.dataset.sid : null;
}

// ── Listeners ──
function setupListeners() {
  document.getElementById('new-tab-btn').addEventListener('click', () => newTab(currentMode));
  document.getElementById('open-external-btn').addEventListener('click', () => openExternalPicker());
  document.getElementById('ext-close').addEventListener('click', () => closeExternalPicker());
  document.getElementById('external-picker').addEventListener('click', (e) => { if (e.target.id === 'external-picker') closeExternalPicker(); });
  document.getElementById('ext-filter').addEventListener('input', () => renderExternalList());
  document.getElementById('ext-filter').addEventListener('keydown', (e) => {
    const items = [...document.querySelectorAll('#ext-list .ext-item')];
    const cur = items.findIndex((x) => x.classList.contains('sel'));
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = Math.max(0, Math.min(items.length - 1, cur + (e.key === 'ArrowDown' ? 1 : -1)));
      items.forEach((x, i) => x.classList.toggle('sel', i === next));
      if (items[next]) items[next].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      (items[cur >= 0 ? cur : 0] || {}).click && items[cur >= 0 ? cur : 0].click();
    } else if (e.key === 'Escape') { closeExternalPicker(); }
  });
  // 会話タブが返事を書いている間は「止める」になる
  document.getElementById('send-btn').addEventListener('click', () => {
    const t = activeChat();
    if (t && t.chat.busy) { window.api.chatInterrupt(activeId); return; }
    send();
  });
  setupChatTools();
  setupLibrary();
  document.getElementById('settings-btn').addEventListener('click', openSettings);

  // Engine suggest dialog (#6): タスクを入れて最適エンジンを判定→そのエンジンで新規タブ
  const engineDialog = document.getElementById('engine-dialog');
  if (engineDialog) {
    document.getElementById('engine-suggest-btn').addEventListener('click', () => {
      document.getElementById('engine-result').classList.add('hidden');
      document.getElementById('engine-live').textContent = '';
      engineDialog.classList.remove('hidden');
      document.getElementById('engine-task-input').focus();
    });
    document.getElementById('engine-close').addEventListener('click', () => engineDialog.classList.add('hidden'));
    engineDialog.addEventListener('click', (e) => { if (e.target === engineDialog) engineDialog.classList.add('hidden'); });
    // 決め手の強さを言葉で添える。弱いときに「これが正解」と言い切らないため。
    const CONFIDENCE_NOTE = { high: '', medium: '（決め手はやや弱め）', low: '（決め手が弱い：好みで選んでよい）' };
    const renderEngineJudge = (r) => {
      const runner = r.runnerUp
        ? `<br><span style="color:var(--fg2)">次点: ${esc(r.runnerUp.label)}（${esc(r.runnerUp.reason)}）</span>`
        : '';
      document.getElementById('engine-result-text').innerHTML =
        `推奨: <b style="color:var(--accent)">${esc(r.label)}</b> <span style="color:var(--fg2);font-size:12px;">${esc(CONFIDENCE_NOTE[r.confidence] || '')}</span>`
        + `<br><span style="color:var(--fg2)">${esc(r.reason)}</span>${runner}`;
      document.getElementById('engine-result').classList.remove('hidden');
      document.querySelectorAll('#engine-result .engine-open').forEach(b => {
        b.classList.toggle('primary', b.dataset.mode === r.engine);
      });
    };
    document.getElementById('engine-judge-btn').addEventListener('click', async () => {
      const task = document.getElementById('engine-task-input').value.trim();
      if (!task) return;
      renderEngineJudge(await window.api.suggestEngine(task));
    });
    // 打っている最中から推奨レーンを出す。判定ボタンを押す前に方向が見えるように。
    let engineLiveTimer = null;
    document.getElementById('engine-task-input').addEventListener('input', (e) => {
      const task = e.target.value.trim();
      const live = document.getElementById('engine-live');
      clearTimeout(engineLiveTimer);
      if (task.length < 4) { live.textContent = ''; return; }
      engineLiveTimer = setTimeout(async () => {
        const r = await window.api.suggestEngine(task);
        live.innerHTML = `→ いまの入力なら <b style="color:var(--accent)">${esc(r.label)}</b>`
          + (r.hits && r.hits.length ? `<span style="color:var(--fg2)">（${esc(r.hits.join('・'))}）</span>` : '');
      }, 250);
    });
    const relayBtn = document.getElementById('relay-run-btn');
    if (relayBtn) relayBtn.addEventListener('click', runRelayFromDialog);
    const relayCancelBtn = document.getElementById('relay-cancel-btn');
    if (relayCancelBtn) relayCancelBtn.addEventListener('click', cancelRelay);
    document.querySelectorAll('#engine-dialog .engine-open').forEach(b => {
      b.addEventListener('click', () => {
        engineDialog.classList.add('hidden');
        newTab(b.dataset.mode);
      });
    });
  }

  // Ship / Store (#8): アクティブタブの作業フォルダで配布先判定→RELEASE.md生成
  const shipCard = document.getElementById('ship-release-card');
  if (shipCard) {
    shipCard.addEventListener('click', async () => {
      const status = document.getElementById('ship-status');
      const cwd = document.getElementById('status-cwd').textContent.trim();
      if (!cwd) { status.textContent = 'アクティブなタブがありません'; return; }
      status.textContent = '判定中...';
      const r = await window.api.generateReleasePlan(cwd);
      if (r && r.ok) {
        status.innerHTML = `配布先: <b style="color:var(--accent)">${esc(r.channel)}</b> → RELEASE.md 生成`;
        window.api.openPath(r.path);
      } else {
        status.textContent = '失敗: ' + ((r && r.error) || '');
      }
    });
  }

  // Work log
  document.getElementById('worklog-toggle').addEventListener('click', toggleWorkLog);
  document.getElementById('board-toggle').addEventListener('click', toggleBoard);
  document.getElementById('board-close').addEventListener('click', closeBoard);
  document.getElementById('worklog-close').addEventListener('click', () => {
    document.getElementById('worklog-panel').classList.add('hidden');
  });

  // Settings dialog
  document.getElementById('settings-close').addEventListener('click', closeSettings);
  document.getElementById('settings-dialog').addEventListener('click', (e) => {
    if (e.target.id === 'settings-dialog') closeSettings();
  });
  document.getElementById('font-dec').addEventListener('click', () => {
    applyFontSize(Math.max(10, (appSettings.fontSize || 14) - 1));
  });
  document.getElementById('font-inc').addEventListener('click', () => {
    applyFontSize(Math.min(24, (appSettings.fontSize || 14) + 1));
  });
  document.getElementById('double-enter-delay').addEventListener('input', (e) => {
    appSettings.doubleEnterDelay = parseInt(e.target.value);
    document.getElementById('double-enter-val').textContent = e.target.value;
    window.api.saveSettings(appSettings);
  });
  document.getElementById('autosave-interval').addEventListener('input', (e) => {
    appSettings.autoSaveInterval = parseInt(e.target.value);
    document.getElementById('autosave-val').textContent = e.target.value;
    window.api.saveSettings(appSettings);
  });

  // Builder
  document.getElementById('builder-scan-btn').addEventListener('click', scanCurrentProject);
  document.querySelectorAll('.bcard').forEach(card => {
    card.addEventListener('click', () => builderCardClicked(card.dataset.target));
  });

  // Builder dev mode toggle (nocode / lowcode)
  document.querySelectorAll('.bdev-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.bdev-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      builderDevMode = btn.dataset.devmode;
    });
  });

  // Builder prompt composer - send button
  document.getElementById('builder-send-btn').addEventListener('click', sendBuilderPrompt);

  // Builder prompt composer - keyboard shortcuts
  document.getElementById('builder-prompt').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      sendBuilderPrompt();
    }
  });

  // Edit this app buttons
  document.getElementById('btn-edit-claude').addEventListener('click', editAppWithClaude);
  document.getElementById('btn-edit-codex').addEventListener('click', editAppWithCodex);
  document.getElementById('btn-open-folder').addEventListener('click', () => window.api.openAppFolder());
  document.getElementById('btn-check-update').addEventListener('click', checkForUpdate);
  document.getElementById('btn-apply-update').addEventListener('click', applyUpdate);
  document.getElementById('btn-clear-worklog').addEventListener('click', async () => {
    await window.api.clearWorkLog();
    const btn = document.getElementById('btn-clear-worklog');
    btn.textContent = '完了';
    setTimeout(() => { btn.textContent = 'クリア'; }, 2000);
  });
  document.getElementById('btn-build-app').addEventListener('click', buildApp);

  // Mode toggle
  document.querySelectorAll('.mode-btn').forEach(b => {
    b.addEventListener('click', () => {
      if (b.dataset.mode === 'web') { openWebPicker(); return; }   // Web はエンジンではない
      if (b.dataset.mode === 'office') { openOffice(); return; }   // オフィスも同じ。全体を見る画面
      switchSessionMode(b.dataset.mode);
    });
  });
  document.getElementById('web-close').addEventListener('click', () => closeWebPicker());
  document.getElementById('web-import-brave').addEventListener('click', () => importBraveChatgpt());
  // 制御窓(Claude Code など)から「この URL を開け」「このタブを閉じろ」
  if (window.api.onOpenWebUrl) window.api.onOpenWebUrl(({ url, title }) => addWebTab({ url, title }));
  if (window.api.onCloseWebTab) window.api.onCloseWebTab(({ wid }) => closeWebTab(wid));
  document.getElementById('web-picker').addEventListener('click', (e) => { if (e.target.id === 'web-picker') closeWebPicker(); });
  document.getElementById('web-url-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = (document.getElementById('web-url').value || '').trim();
    if (!v) return;
    closeWebPicker();
    // URL でなければ検索として開く(「ブラウザ」から調べものを始められるように)
    const looksUrl = /^https?:\/\//i.test(v) || /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(v);
    addWebTab({ url: /^https?:\/\//i.test(v) ? v : looksUrl ? `https://${v}` : `https://www.google.com/search?q=${encodeURIComponent(v)}` });
  });

  // UI toggle
  document.querySelectorAll('.ui-btn').forEach(b => {
    b.addEventListener('click', () => {
      setUiMode(b.dataset.ui);
      saveTabState();
    });
  });

  // ── Textarea input ──
  const ta = document.getElementById('prompt-input');
  let isComposing = false;
  let lastEnterTime = 0;
  let enterHintTimer = null;

  ta.addEventListener('compositionstart', () => { isComposing = true; });
  ta.addEventListener('compositionend', () => { isComposing = false; });

  ta.addEventListener('keydown', (e) => {
    if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); navHist(-1); return; }
    if (e.altKey && e.key === 'ArrowDown') { e.preventDefault(); navHist(1); return; }

    // Enter = send, Shift+Enter = newline
    if (e.key === 'Enter' && !e.shiftKey) {
      if (isComposing || e.isComposing) return;
      e.preventDefault();

      if (!ta.value.trim()) {
        // Empty: send Enter to PTY (for yes/no confirmations) with retry
        if (activeId) {
          (async () => {
            for (let i = 0; i < 3; i++) {
              const r = await window.api.sendInput(activeId, '\r');
              if (r && r.ok) break;
              await new Promise(resolve => setTimeout(resolve, 100));
            }
          })();
        }
      } else {
        send();
      }
    }
  });

  ta.addEventListener('input', () => {
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 200) + 'px';
    scheduleEngineNudge(ta.value);
  });

  // 示唆のボタン。渡す / このまま。
  // 自動振り分けの入切
  const autoRouteToggle = document.getElementById('auto-route-toggle');
  if (autoRouteToggle) {
    autoRouteToggle.checked = autoRouteOn;
    autoRouteToggle.addEventListener('change', (e) => setAutoRoute(e.target.checked));
  }

  const nudgeGo = document.getElementById('engine-nudge-go');
  const nudgeDismiss = document.getElementById('engine-nudge-dismiss');
  if (nudgeGo) nudgeGo.addEventListener('click', handoffToEngine);
  if (nudgeDismiss) nudgeDismiss.addEventListener('click', () => {
    nudgeMuted = true;
    hideEngineNudge();
  });

  // Quick buttons (Y/N/interrupt/escape)
  document.querySelectorAll('.qbtn').forEach(b => {
    b.addEventListener('click', () => {
      if (!activeId || !b.dataset.input) return;
      const raw = b.dataset.input
        .replace(/\\r/g, '\r')
        .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
      window.api.sendInput(activeId, raw);
      // Don't scroll here — xterm.js auto-scrolls on new output if already at bottom.
      // Forcing scrollToBottom() before PTY response arrives causes viewport jump.
      // Visual feedback
      b.classList.add('qbtn-pressed');
      setTimeout(() => { b.classList.remove('qbtn-pressed'); }, 400);
    });
  });

  // Sidebar: click command to send
  document.querySelectorAll('.cmd').forEach(el => {
    el.addEventListener('click', () => {
      if (!activeId) return;
      window.api.sendInput(activeId, el.dataset.cmd + '\r');
    });
  });

  // Sidebar: click prompt example to fill input
  document.querySelectorAll('.prompt-ex').forEach(el => {
    el.addEventListener('click', () => {
      const ta = document.getElementById('prompt-input');
      ta.value = el.dataset.prompt;
      ta.focus();
    });
  });

  // Keyboard shortcuts (global)
  document.addEventListener('keydown', (e) => {
    // Don't intercept when typing in textarea
    const inTextarea = document.activeElement === ta;

    if ((e.metaKey || e.ctrlKey) && e.key === 't') { e.preventDefault(); newTab(currentMode); }
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'r' || e.key === 'R')) { e.preventDefault(); reloadActiveEngine(); }
    if ((e.metaKey || e.ctrlKey) && e.key === 'w') { e.preventDefault(); if (activeId) closeTab(activeId); }
    if ((e.metaKey || e.ctrlKey) && e.key === 's') {
      e.preventDefault();
      window.api.saveSessions();
      saveTabState();
      setStatus('ready', '保存しました');
      setTimeout(() => setStatus('ready', '準備完了'), 2000);
    }
    if ((e.metaKey || e.ctrlKey) && e.key === ',') { e.preventDefault(); openSettings(); }
    // Cmd+Shift+B: 案件ボード（どのタブが動いていて、どれが自分待ちか）
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'b' || e.key === 'B')) {
      e.preventDefault();
      toggleBoard();
    }
    // Cmd+Shift+E: エンジン判定（どのレーンで着手するか迷ったとき）
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'e' || e.key === 'E')) {
      e.preventDefault();
      document.getElementById('engine-suggest-btn')?.click();
    }
    if ((e.metaKey || e.ctrlKey) && e.key >= '1' && e.key <= '9') {
      e.preventDefault();
      const ids = [...tabs.keys()];
      if (ids[parseInt(e.key) - 1]) switchTab(ids[parseInt(e.key) - 1]);
    }
  });

  // Menu actions
  window.api.onMenuAction((action) => {
    switch (action) {
      case 'new-tab': newTab(currentMode); break;
      case 'open-external': openExternalPicker(); break;
      case 'open-web': openWebPicker(); break;
      case 'import-brave-chatgpt': importBraveChatgpt(); break;
      case 'close-tab': if (activeId) closeTab(activeId); break;
      case 'saved':
        setStatus('ready', '保存しました');
        setTimeout(() => setStatus('ready', '準備完了'), 2000);
        break;
      case 'settings': openSettings(); break;
      case 'edit-app-claude': editAppWithClaude(); break;
      case 'check-update': openSettings(); checkForUpdate(); break;
    }
  });

  // 外部から ariya:// で開かれたとき (Fleet View →「このセッションを開く」)
  // 既に開いているタブならそこへ切り替え、無ければ --resume 付きで起こす。
  window.api.onOpenSession(async (req) => {
    if (!req) return;
    try {
      if (req.action === 'focus' && req.sessionId && tabs.has(req.sessionId)) {
        switchTab(req.sessionId);
        return;
      }
      if (req.action === 'resume' && req.conversationId) {
        // 会話タブが既定の画面なら、Claude の続きも会話タブで開く(端末ではなく吹き出しで)
        const m = req.mode || 'claude';
        await restoreTab({
          mode: m === 'claude' && currentMode === 'chat' ? 'chat' : m,
          cwd: req.cwd || undefined,
          name: req.name || undefined,
          conversationId: req.conversationId,
        });
        return;
      }
      await newTab(req.mode || 'claude', req.cwd || undefined);
    } catch (err) {
      console.error('open-session failed:', err);
    }
  });

  // Agent mode controls
  document.querySelectorAll('.alayout-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      agentLayout = btn.dataset.layout;
      document.querySelectorAll('.alayout-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const tc = document.getElementById('terminal-container');
      tc.classList.remove('layout-cols', 'layout-rows', 'layout-grid');
      tc.classList.add(`layout-${agentLayout}`);
      updateAgentGrid();
      setTimeout(() => refitAllTerminals(), 50);
    });
  });
  document.getElementById('agent-add-claude').addEventListener('click', async () => {
    await newTab('claude');
    if (uiMode === 'agent') {
      updateAgentGrid();
      updateAgentCount();
      setTimeout(() => refitAllTerminals(), 100);
    }
  });
  document.getElementById('agent-add-shell').addEventListener('click', async () => {
    await newTab('shell');
    if (uiMode === 'agent') {
      updateAgentGrid();
      updateAgentCount();
      setTimeout(() => refitAllTerminals(), 100);
    }
  });

  // Drag & Drop
  document.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
    document.getElementById('app').classList.add('drag-over');
  });
  document.addEventListener('dragleave', (e) => {
    if (e.target === document.documentElement || e.target === document.body) {
      document.getElementById('app').classList.remove('drag-over');
    }
  });
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    document.getElementById('app').classList.remove('drag-over');
    const files = e.dataTransfer.files;
    if (!files || files.length === 0) return;
    const paths = Array.from(files).map(f => (window.api.pathForFile ? window.api.pathForFile(f) : f.path)).filter(Boolean);
    if (paths.length === 0) return;

    // Shift+ドロップ: 従来どおりフォルダを新規タブで開く
    if (e.shiftKey) {
      newTabWithCwd(currentMode, paths[0]);
      return;
    }

    // 通常ドロップ: ファイル/フォルダのパスをアクティブ入力に挿入(shellエスケープ)
    const quoted = paths.map(quoteDropPath).join(' ');
    const ta = document.getElementById('builder-prompt') && document.body.dataset.ui === 'builder'
      ? document.getElementById('builder-prompt')
      : document.getElementById('prompt-input');
    if (!ta) { newTabWithCwd(currentMode, paths[0]); return; }
    const needsSpace = ta.value && !ta.value.endsWith(' ');
    ta.value += (needsSpace ? ' ' : '') + quoted + ' ';
    ta.focus();
    ta.dispatchEvent(new Event('input'));
  });
}

// 入力欄への画像の貼り付け(スクショなど)。端末には画像を渡せないので、ファイルに落として
// そのパスを入れる。Claude / Codex はパスを渡せば画像を読む
function insertPathIntoPrompt(p) {
  const ta = document.getElementById('builder-prompt') && document.body.dataset.ui === 'builder'
    ? document.getElementById('builder-prompt')
    : document.getElementById('prompt-input');
  if (!ta || !p) return false;
  const needsSpace = ta.value && !ta.value.endsWith(' ');
  ta.value += (needsSpace ? ' ' : '') + quoteDropPath(p) + ' ';
  ta.focus();
  ta.dispatchEvent(new Event('input'));
  return true;
}
document.addEventListener('paste', async (e) => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items || !window.api.saveClipboardImage) return;
  const hasImage = Array.from(items).some((it) => it.kind === 'file' && /^image\//.test(it.type));
  if (!hasImage) return;
  e.preventDefault();
  const p = await window.api.saveClipboardImage();
  if (p) insertPathIntoPrompt(p);
});

// ドロップされたファイル/フォルダのパスを shell 安全にクォート
function quoteDropPath(p) {
  if (/^[A-Za-z0-9_./~@%+=:,-]+$/.test(p)) return p;
  return "'" + String(p).replace(/'/g, "'\\''") + "'";
}

// ── Enter hint ──
function showEnterHint() {
  const hint = document.getElementById('enter-hint');
  if (hint) {
    hint.classList.remove('hidden');
    document.getElementById('prompt-input').classList.add('enter-pending');
  }
}
function hideEnterHint() {
  const hint = document.getElementById('enter-hint');
  if (hint) {
    hint.classList.add('hidden');
    document.getElementById('prompt-input').classList.remove('enter-pending');
  }
}

// ── UI Mode ──
function setUiMode(mode) {
  uiMode = mode;
  document.body.dataset.ui = mode;
  if (typeof placeVoiceButton === 'function') placeVoiceButton();
  document.querySelectorAll('.ui-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.ui === mode);
  });
  tabs.forEach(t => {
    if (t.pane.classList.contains('active')) {
      // Capture scroll state before async refit
      const wasAtBottom = t.term.buffer.active.viewportY >= t.term.buffer.active.baseY;
      const savedViewportY = t.term.buffer.active.viewportY;
      setTimeout(() => {
        try {
          t.fit.fit();
          const sid = getTabSessionId(t.tabEl);
          if (sid) window.api.resizeTerminal(sid, t.term.cols, t.term.rows);
          requestAnimationFrame(() => {
            if (wasAtBottom) {
              t.term.scrollToBottom();
            } else {
              t.term.scrollToLine(savedViewportY);
            }
          });
        } catch (_) {}
      }, 80);
    }
  });
  if (mode === 'agent') {
    // Set layout class on terminal container
    const tc = document.getElementById('terminal-container');
    tc.classList.remove('layout-cols', 'layout-rows', 'layout-grid');
    tc.classList.add(`layout-${agentLayout}`);
    // Ensure at least 2 sessions for agent mode
    if (tabs.size < 2) {
      newTab('claude').then(() => {
        updateAgentGrid();
        updateAgentCount();
        refitAllTerminals();
      });
    } else {
      updateAgentGrid();
      updateAgentCount();
      setTimeout(() => refitAllTerminals(), 100);
    }
    document.getElementById('prompt-input').focus();
  } else if (mode === 'chat') {
    initChatProviders();
    document.getElementById('chat-input').focus();
  } else if (mode === 'simple' || mode === 'builder' || mode === 'harness') {
    // Clear agent grid inline styles
    document.getElementById('terminal-container').style.gridTemplateRows = '';
    document.getElementById('prompt-input').focus();
    if (mode === 'builder') scanCurrentProject();
    if (mode === 'harness') refreshHarnessPanel();
  } else {
    document.getElementById('terminal-container').style.gridTemplateRows = '';
    const tab = tabs.get(activeId);
    if (tab) {
      tab.term.focus();
      tab.term.scrollToBottom();
    }
  }
}

// エンジン(Claude/Codex/Gemini CLI)更新後、アプリ全体を再起動せず
// アクティブなタブのエンジンだけ再起動して新バージョンを反映する (#2 / Cmd+Shift+R)。
async function reloadActiveEngine() {
  if (!activeId) return;
  const tab = tabs.get(activeId);
  if (!tab || !tab.session) return;
  const mode = tab.session.mode;
  if (mode === 'shell') return; // 通常シェルは対象外
  await switchSessionMode(mode);
}

// ── Session Mode Switch ──
async function switchSessionMode(newMode) {
  if (!activeId) return;
  const tab = tabs.get(activeId);
  if (!tab) return;
  // 会話タブは端末と中身の形が違うので、その場で差し替えない。同じフォルダで隣に開く
  // (会話は閉じずに残る。端末で細かく見たいとき・端末から会話に戻るとき)
  if (newMode === 'chat' || (tab.session && tab.session.mode === 'chat')) {
    if (tab.session && tab.session.mode === newMode) return;
    await newTab(newMode, tab.session && tab.session.cwd);
    return;
  }

  currentMode = newMode;
  document.querySelectorAll('.mode-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.mode === newMode);
  });

  const oldSid = getTabSessionId(tab.tabEl);
  window.api.removeListeners(oldSid);
  tab.term.clear();
  const modeLabel = newMode === 'claude' ? 'Claude Code' : newMode === 'codex' ? 'Codex' : newMode === 'gemini' ? 'Gemini' : newMode === 'grok' ? 'Grok' : 'Terminal';
  tab.term.write(`\x1b[36m${modeLabel} を起動中...\x1b[0m\r\n`);

  const result = await window.api.switchMode(oldSid, newMode);
  if (!result) return;

  // Update session and tab data attribute
  tab.session = { id: result.newId, name: result.name, cwd: result.cwd, mode: newMode };
  tab.tabEl.dataset.sid = result.newId;
  tab.ended = false;
  tab.tabEl.classList.remove('ended');

  // Re-bind output
  window.api.onSessionOutput(result.newId, (d) => {
    tab.term.write(d);
    detectActivity(d, result.newId);
  });
  window.api.onSessionExit(result.newId, () => {
    tab.term.write('\r\n\x1b[33m[終了]\x1b[0m\r\n');
    tab.tabEl.classList.add('ended');
    tab.ended = true;
    setStatus('ended', '終了しました');
  });

  window.api.resizeTerminal(result.newId, tab.term.cols, tab.term.rows);

  // Update tab UI
  tab.tabEl.querySelector('.tname').textContent = result.name;
  const icon = newMode === 'claude' ? 'AI' : newMode === 'codex' ? 'CX' : newMode === 'gemini' ? 'GM' : newMode === 'grok' ? 'GK' : '>';
  tab.tabEl.querySelector('.tab-icon').textContent = icon;
  // Update pane header
  if (tab.paneHeader) {
    tab.paneHeader.querySelector('.ph-icon').textContent = icon;
    tab.paneHeader.querySelector('.ph-name').textContent = result.name;
  }

  // Update Map key
  tabs.delete(activeId);
  if (typeof renderProjbar === 'function') renderProjbar();
  forgetTail(activeId);
  activeId = result.newId;
  tabs.set(result.newId, tab);
  if (typeof renderProjbar === 'function') renderProjbar();

  updateStatusMode(newMode);
  saveTabState();
}

// ── Tab Management ──
// ── 他のアプリの会話を開く ────────────────────────────────
// Claude デスクトップ / Codex Desktop / ChatGPT Work の会話は記録が手元にあるので、
// 同じ会話を `claude --resume` / `codex resume` でこのアプリのタブとして続けられる。
// デスクトップアプリを別に開いてメモリを食わなくて済む(本人の望み)。
let externalItems = [];
async function openExternalPicker() {
  const el = document.getElementById('external-picker');
  el.classList.remove('hidden');
  document.getElementById('ext-list').innerHTML = '<div class="ext-note">読み込んでいます…</div>';
  const r = await window.api.listExternalConversations();
  externalItems = (r && r.items) || [];
  renderExternalList();
  const f = document.getElementById('ext-filter');
  f.value = ''; f.focus();
}
function closeExternalPicker() { document.getElementById('external-picker').classList.add('hidden'); }
function renderExternalList() {
  const q = (document.getElementById('ext-filter').value || '').trim().toLowerCase();
  const list = document.getElementById('ext-list');
  const open = new Set([...tabs.values()].map((t) => t.session && t.session.conversationId).filter(Boolean));
  const items = externalItems.filter((x) => !q || `${x.title} ${x.cwd} ${x.app}`.toLowerCase().includes(q));
  if (!items.length) { list.innerHTML = '<div class="ext-note">該当する会話がありません</div>'; return; }
  list.innerHTML = '';
  items.forEach((x, i) => {
    const row = document.createElement('div');
    row.className = 'ext-item' + (i === 0 ? ' sel' : '');
    const when = new Date(x.mtime);
    const short = (x.cwd || '').replace(/^\/Users\/[^/]+/, '~');
    row.innerHTML = `<span class="ext-app" data-engine="${x.engine}">${esc(x.app)}${open.has(x.id) ? ' · 開いています' : ''}</span>`
      + `<span class="ext-title" title="${esc(x.title)}">${esc(x.title)}</span>`
      + `<span><span class="ext-cwd" title="${esc(short)}">${esc(short)}</span> <span class="ext-when">${when.getMonth() + 1}/${when.getDate()} ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}</span></span>`;
    row.addEventListener('click', async () => {
      closeExternalPicker();
      // 既に同じ会話のタブがあればそこへ
      for (const [id, t] of tabs) if (t.session && t.session.conversationId === x.id) { switchTab(id); return; }
      await restoreTab({ mode: x.engine, cwd: x.cwd || undefined, name: x.title, conversationId: x.id });
    });
    list.appendChild(row);
  });
}

// ── Web タブ ────────────────────────────────────────────────
// koach-os(Alfred)・claude.ai・chatgpt.com をこのアプリの中のタブとして開く。
// 会話の中身を読むのではなく「窓を1つにまとめる」ためのもの。Claude.app や
// ChatGPT.app を別に立ち上げずに済む(本人: デスクトップアプリをいくつも開きたくない)。
// ログインは partition=persist:web に残るので次回も入ったまま。
// ⚠️ 端末タブ(tabs)とは別の Map。activeId(声や入力欄の宛先)は端末のまま変えない。
const webTabs = new Map();
let activeWebId = null;
const WEB_PRESETS = [
  { label: 'Alfred (koach-os)', url: 'https://koach-os.vercel.app/', note: '司令塔。話しかける・予定・判断待ち' },
  // ⚠️ claude.ai/ は最後に使った画面(本人は Claude Code)へ飛ぶので、チャットは /new で開く
  { label: 'Claude チャット', url: 'https://claude.ai/new', note: '普段のチャット(新しい会話)' },
  { label: 'ChatGPT チャット', url: 'https://chatgpt.com/?model=auto', note: '普段のチャット(Codex ではなく)' },
  { label: 'Fleet View', url: 'http://127.0.0.1:7373/', note: '従業員と割り振り(bash run.sh が要る)' },
];
// Electron のままの UA だと Google のログインが「安全でないブラウザ」と弾く。Chrome として名乗る
// ⚠️ productName は "Ariya Bridge" と空白入り。旧 /Ariya[^ ]*\// は空白で止まって残していた。
//    正本は main.js の setupWebSession()(セッション全体に効く)。ここは webview 属性の保険。
const WEB_UA = String((typeof navigator !== 'undefined' && navigator.userAgent) || '').replace(/ ?Electron\/[\d.]+/, '').replace(/ ?Ariya Bridge\/[\d.]+/, '').replace(/ ?Bridgework\/[\d.]+/, '').replace(/ ?Ariya[^ ]*\/[\d.]+/, '').replace(/ ?claude-code-desktop\/[\d.]+/, '');

function openWebPicker() {
  const el = document.getElementById('web-picker');
  const box = document.getElementById('web-presets');
  box.innerHTML = '';
  for (const p of WEB_PRESETS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.innerHTML = `${esc(p.label)}<small>${esc(p.note)}</small>`;
    b.addEventListener('click', () => { closeWebPicker(); addWebTab({ url: p.url, title: p.label }); });
    box.appendChild(b);
  }
  el.classList.remove('hidden');
  const f = document.getElementById('web-url'); f.value = ''; f.focus();
}
function closeWebPicker() { document.getElementById('web-picker').classList.add('hidden'); }

// Brave のログイン(chatgpt.com/openai.com)をこのアプリへ取り込み、ChatGPT のタブを開く。
// Google の埋め込みログイン拒否を避けるため、ログイン操作ではなく「ログイン済み」を移す。
async function importBraveChatgpt() {
  // ⚠️ 画面の下の細い帯(setStatus)だけだと本人が気づかない。押したボタンの場所に出す。
  const btn = document.getElementById('web-import-brave');
  const note = btn && btn.parentElement.querySelector('small');
  const say = (msg, bad) => {
    setStatus(bad ? 'error' : 'ready', msg);
    if (note) { note.textContent = msg; note.style.color = bad ? 'var(--red, #f7768e)' : 'var(--green, #9ece6a)'; }
  };
  if (btn) { btn.disabled = true; btn.textContent = '取り込み中…'; }
  if (note) { note.textContent = 'Mac が「キーチェーンにアクセスしようとしています」と聞いてきたら、Mac のパスワードを入れて「許可」を押してください。'; note.style.color = ''; }
  setStatus('working', 'Brave から ChatGPT のログインを取り込み中…');

  let r;
  try { r = await window.api.importBraveChatgpt(); }
  catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }

  if (btn) { btn.disabled = false; btn.textContent = 'Brave から ChatGPT のログインを取り込む'; }
  if (r && r.ok) {
    say(`取り込めました(${r.set} 件)。ChatGPT のタブを開きます。まだログイン画面が出るときは、もう一度このボタンを押してください。`);
    closeWebPicker();
    addWebTab({ url: 'https://chatgpt.com/', title: 'ChatGPT' });
  } else {
    say(`取り込めませんでした: ${(r && r.error) || '不明'}。Brave で ChatGPT にログインしているか確認してください。`, true);
  }
}

function saveWebTabs() {
  window.api.saveWebTabs([...webTabs.values()].map((w) => ({ id: w.id, url: w.url, title: w.title })));
}
async function restoreWebTabs() {
  let rows = [];
  try { rows = await window.api.loadWebTabs(); } catch (_) { rows = []; }
  const keep = activeId;
  for (const r of rows) addWebTab({ id: r.id, url: r.url, title: r.title, silent: true });
  if (keep && tabs.has(keep)) switchTab(keep);
}

function addWebTab({ id, url, title, silent }) {
  if (!/^https?:\/\//i.test(url || '')) return null;
  // 同じ URL のタブが既にあればそこへ
  for (const [wid, w] of webTabs) if (w.url === url) { if (!silent) switchWebTab(wid); return wid; }
  const wid = id || `w_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  let host = url; try { host = new URL(url).host; } catch (_) {}
  const w = { id: wid, url, title: title || host };

  const tabEl = document.createElement('div');
  tabEl.className = 'tab web';
  tabEl.dataset.wid = wid;
  tabEl.innerHTML = `<span class="tab-icon">WW</span><span class="tname">${esc(w.title)}</span><span class="tab-badge"></span><span class="tclose">&times;</span>`;
  // ⚠️ #tabs は max-width 60% でスクロールバー無しの横スクロール。端末タブが 15 本あると
  //    末尾に足した Web タブは画面の外に出て「タブがどこかに消えた」になる(2026-09-11)。
  //    Web タブは先頭(信号機の隣)に置き、開いたときは必ず見える位置まで寄せる。
  document.getElementById('tabs').prepend(tabEl);

  const pane = document.createElement('div');
  pane.className = 'pane web';
  const bar = document.createElement('div');
  bar.className = 'web-bar';
  bar.innerHTML = `<button data-act="back" title="戻る">‹</button><button data-act="fwd" title="進む">›</button><button data-act="reload" title="再読み込み">↻</button><span class="web-url" title="${esc(url)}">${esc(url)}</span><button data-act="to-chat" class="wb-text" title="このページ(選択していればその部分)を会話に添付する。YouTube は字幕">📎 会話に渡す</button><button data-act="to-note" class="wb-text" title="このページを読み解いて情報ノートに保存">📥 ノートにする</button><button data-act="ext" title="いつものブラウザで開く">⧉</button>`;
  pane.appendChild(bar);
  const view = document.createElement('webview');
  // ⚠️ 2026-11-03: 起動時の復元で Web タブ(claude.ai / ChatGPT / Alfred)を全部読み込んでいた。
  //    1枚ずつがブラウザ1枚分のメモリを食う。復元したものは開いた時点で読み込む
  if (silent) view.dataset.lazySrc = url; else view.setAttribute('src', url);
  view.setAttribute('partition', 'persist:web');
  view.setAttribute('allowpopups', '');
  view.setAttribute('useragent', WEB_UA);
  pane.appendChild(view);
  document.getElementById('terminal-container').appendChild(pane);

  bar.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    try {
      if (b.dataset.act === 'back') view.goBack();
      else if (b.dataset.act === 'fwd') view.goForward();
      else if (b.dataset.act === 'reload') view.reload();
      else if (b.dataset.act === 'ext') window.api.openExternal ? window.api.openExternal(w.url) : window.open(w.url);
      else if (b.dataset.act === 'to-chat') webTabToChat(w, b);
      else if (b.dataset.act === 'to-note') webTabToNote(w);
    } catch (_) {}
  });
  // 外(制御窓)から読める・押せるように、中身の webContents を main に知らせる
  view.addEventListener('dom-ready', () => {
    try { window.api.webTabAttached({ wid, wcId: view.getWebContentsId(), url: w.url, title: w.title }); } catch (_) {}
  });
  view.addEventListener('page-title-updated', (e) => {
    w.title = (e.title || w.title).slice(0, 80);
    tabEl.querySelector('.tname').textContent = w.title;
    saveWebTabs();
  });
  view.addEventListener('did-navigate', (e) => {
    if (e.url === 'about:blank') return;   // 眠らせたときの空ページ。元の URL を覚えたまま
    w.url = e.url; bar.querySelector('.web-url').textContent = e.url; bar.querySelector('.web-url').title = e.url;
    saveWebTabs();
  });
  view.addEventListener('did-navigate-in-page', (e) => {
    if (e.isMainFrame) { w.url = e.url; bar.querySelector('.web-url').textContent = e.url; saveWebTabs(); }
  });

  tabEl.addEventListener('click', (e) => { if (!e.target.closest('.tclose')) switchWebTab(wid); });
  tabEl.querySelector('.tclose').addEventListener('click', (e) => { e.stopPropagation(); closeWebTab(wid); });

  Object.assign(w, { tabEl, pane, view });
  webTabs.set(wid, w);
  saveWebTabs();
  if (!silent) switchWebTab(wid);
  return wid;
}

// 見ていない Web タブを眠らせる(2026-11-03)。1枚がブラウザ1枚分のメモリを食う。
// 20分見ていない・音を出していないタブは中身を外し、開いたときに読み直す(上の lazySrc と同じ仕組み)
const WEB_IDLE_MS = 20 * 60 * 1000;
const webIdleTimer = setInterval(() => {
  const now = Date.now();
  for (const [wid, w] of webTabs) {
    const visible = wid === activeWebId && document.body.dataset.tabkind === 'web';
    if (visible || !w.seenAt) { w.seenAt = now; continue; }
    if (!w.view || w.view.dataset.lazySrc || now - w.seenAt < WEB_IDLE_MS) continue;
    try { if (w.view.isCurrentlyAudible && w.view.isCurrentlyAudible()) { w.seenAt = now; continue; } } catch (_) {}
    w.view.dataset.lazySrc = w.url;
    try { w.view.setAttribute('src', 'about:blank'); } catch (_) {}
  }
}, 60 * 1000);
if (webIdleTimer && webIdleTimer.unref) webIdleTimer.unref();   // テスト(node)で読んだときに終わらなくなるのを防ぐ

function switchWebTab(wid) {
  const w = webTabs.get(wid); if (!w) return;
  activeWebId = wid;
  if (w.view && w.view.dataset.lazySrc) { w.view.setAttribute('src', w.view.dataset.lazySrc); delete w.view.dataset.lazySrc; }
  document.body.dataset.tabkind = 'web';
  tabs.forEach((t) => { t.tabEl.classList.remove('active'); t.pane.classList.remove('active'); });
  webTabs.forEach((x, xid) => { const on = xid === wid; x.tabEl.classList.toggle('active', on); x.pane.classList.toggle('active', on); });
  try { w.tabEl.scrollIntoView({ inline: 'nearest', block: 'nearest' }); } catch (_) {}
  document.getElementById('status-cwd').textContent = w.url;
  document.querySelectorAll('.mode-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === 'office' && w.url.startsWith('http://127.0.0.1:7373/')));
  setTimeout(() => { try { w.view.focus(); } catch (_) {} }, 50);
}

function closeWebTab(wid) {
  const w = webTabs.get(wid); if (!w) return;
  w.tabEl.remove(); w.pane.remove();
  webTabs.delete(wid);
  try { window.api.webTabClosed(wid); } catch (_) {}
  saveWebTabs();
  if (activeWebId === wid) {
    activeWebId = null;
    const next = webTabs.keys().next();
    if (!next.done) switchWebTab(next.value);
    else if (activeId && tabs.has(activeId)) switchTab(activeId);
    else if (tabs.size) switchTab(tabs.keys().next().value);
  }
}

async function newTab(mode, cwd) {
  try {
    const session = await window.api.createSession({ mode: mode || 'claude', cwd });
    addTab(session);
    // ⚠️ 左メニューへの描き直しが addTab の外(別の tabs.set)にしか入っておらず、
    //    プロジェクトの ＋ で開いた会話が塊に入らなかった(9/24 実測)。開いたら必ず描き直す
    if (typeof renderProjbar === 'function') renderProjbar();
    return session;                 // 声から開いたとき、どれを開いたか返す
  } catch (err) {
    console.error('Session create failed:', err);
    return null;
  }
}

async function newTabWithCwd(mode, droppedPath) {
  const cwd = await window.api.resolveCwd(droppedPath);
  await newTab(mode, cwd);
}

// ── 会話タブ (2026-11-03) ───────────────────────────────────────
// 端末ではなく吹き出しで見せるタブ。中身は Claude Code なので、ファイル・コマンド・
// Gmail/カレンダー/Notion の連携・スキルがそのまま使える(研究・メール・大学業務もここで)。
let chatPresets = null;
async function getChatPresets() {
  if (!chatPresets) {
    try { chatPresets = await window.api.chatPresets(); } catch (_) { chatPresets = null; }
    if (!chatPresets && window.BridgeworkChatPresets) {
      const P = window.BridgeworkChatPresets;
      chatPresets = { purposes: P.PURPOSES, characters: P.CHARACTERS, models: P.MODELS };
    }
  }
  return chatPresets;
}
function characterById(id) {
  const list = (chatPresets && chatPresets.characters) || (window.BridgeworkChatPresets && window.BridgeworkChatPresets.CHARACTERS) || [];
  const want = (id === 'ariya' || id === 'bell') ? 'watari' : id;   // 改名前の会話の id
  return list.find((c) => c.id === want) || list[0] || { id: 'watari', name: 'ワタリ', initial: 'ワ', color: '#5b6cff' };
}
let chatSpeakDefault = (() => { try { return localStorage.getItem('ariya:chat-speak') === 'on'; } catch (_) { return false; } })();

async function addChatTab(session, { transcript } = {}) {
  const presets = await getChatPresets();
  session.chat = session.chat || { model: 'sonnet', purpose: 'general', character: 'watari' };
  const tabEl = document.createElement('div');
  tabEl.className = 'tab chat';
  tabEl.dataset.sid = session.id;
  tabEl.innerHTML = `<span class="tab-icon">💬</span><span class="tname">${esc(session.name)}</span><span class="tab-badge"></span><span class="tclose">&times;</span>`;
  const tabsContainer = document.getElementById('tabs');
  tabsContainer.appendChild(tabEl);
  requestAnimationFrame(() => { tabsContainer.scrollLeft = tabsContainer.scrollWidth; });

  let data = null;
  const view = window.BridgeworkChatView.create({
    session, presets,
    api: window.api,
    character: characterById(session.chat.character),
    speakDefault: chatSpeakDefault,
    getSessionId: () => getTabSessionId(tabEl),
    onBusy: (busy) => {
      tabEl.classList.toggle('busy', busy);
      if (getTabSessionId(tabEl) === activeId) updateComposerForTab();
    },
    onTitle: (text) => {
      // 最初の発言で名前を付ける(「新しい会話」のまま並ぶと見分けがつかない)
      if (session.name === '新しい会話' || !session.name) {
        session.name = text.replace(/\s+/g, ' ').slice(0, 28);
        tabEl.querySelector('.tname').textContent = session.name;
        if (typeof renderProjbar === 'function') renderProjbar();
      }
    },
    onAttention: (kind) => {
      if (getTabSessionId(tabEl) === activeId) return;
      const badge = tabEl.querySelector('.tab-badge');
      if (badge) { badge.classList.add('visible'); badge.classList.toggle('approval', kind === 'approval'); }
    },
    onPurpose: (purpose) => configureChat({ purpose }),
  });
  const pane = view.pane;
  const paneHeader = document.createElement('div');
  paneHeader.className = 'pane-header';
  paneHeader.innerHTML = `<span class="ph-icon">💬</span><span class="ph-name">${esc(session.name)}</span><span class="ph-cwd">${esc(session.cwd || '')}</span><span class="ph-status"></span>`;
  pane.prepend(paneHeader);
  document.getElementById('terminal-container').appendChild(pane);

  data = { term: view.term, fit: view.fit, tabEl, pane, paneHeader, session, ended: false, chat: view };
  tabs.set(session.id, data);
  window.api.onChatEvent(session.id, (ev) => view.handle(ev, true));

  tabEl.addEventListener('click', (e) => {
    if (!e.target.closest('.tclose')) { const sid = getTabSessionId(tabEl); if (sid) switchTab(sid); }
  });
  tabEl.querySelector('.tclose').addEventListener('click', (e) => {
    e.stopPropagation(); const sid = getTabSessionId(tabEl); if (sid) closeTab(sid);
  });
  if (transcript && session.conversationId) view.loadTranscript(session.conversationId, session.cwd);
  switchTab(session.id);
  if (typeof renderProjbar === 'function') renderProjbar();
  return data;
}

function activeChat() {
  const t = activeId && tabs.get(activeId);
  return t && t.chat ? t : null;
}

async function configureChat(next) {
  const t = activeChat();
  if (!t) return;
  const sid = getTabSessionId(t.tabEl);
  const r = await window.api.chatConfigure(sid, next);
  if (!r) return;
  t.session.chat = { model: r.model, purpose: r.purpose, character: r.character };
  if (r.cwd) t.session.cwd = r.cwd;
  t.chat.setCharacter(characterById(r.character));
  updateComposerForTab();
  window.api.saveSessions();
}

// 入力欄の上の「用途・モデル・キャラ・フォルダ・読み上げ」。会話タブのときだけ出す
function updateComposerForTab() {
  const t = activeId && tabs.get(activeId);
  const isChat = !!(t && t.chat);
  document.body.dataset.tabkind = isChat ? 'chat' : 'term';
  if (isChat) lastChatId = activeId;
  renderAttachChips();
  const bar = document.getElementById('chat-tools');
  const sendBtn = document.getElementById('send-btn');
  const ta = document.getElementById('prompt-input');
  if (!isChat) {
    if (sendBtn) { sendBtn.textContent = '送信'; sendBtn.classList.remove('stop'); }
    if (ta) ta.placeholder = 'プロンプトを入力... (Enter で送信, Shift+Enter で改行)';
    return;
  }
  const c = t.session.chat || {};
  const presets = chatPresets || {};
  const fill = (id, rows, cur, label) => {
    const s = document.getElementById(id);
    if (!s) return;
    s.innerHTML = (rows || []).map((r) => `<option value="${esc(r.id)}"${r.id === cur ? ' selected' : ''}>${esc(label(r))}</option>`).join('');
  };
  fill('chat-purpose', presets.purposes, c.purpose, (r) => `${r.icon} ${r.label}`);
  fill('chat-model', presets.models, c.model, (r) => `${r.label} — ${r.hint}`);
  fill('chat-character', presets.characters, c.character, (r) => r.name);
  const cwdBtn = document.getElementById('chat-cwd');
  if (cwdBtn) {
    const home = (t.session.cwd || '').replace(/^\/Users\/[^/]+/, '~');
    cwdBtn.textContent = '📁 ' + (home.split('/').slice(-2).join('/') || '~');
    cwdBtn.title = t.session.cwd || '';
  }
  const sp = document.getElementById('chat-speak');
  if (sp) { sp.classList.toggle('on', t.chat.speakOn); sp.textContent = t.chat.speakOn ? '🔊 読み上げ' : '🔈 読み上げ'; }
  if (sendBtn) {
    sendBtn.textContent = t.chat.busy ? '■ 止める' : '送信';
    sendBtn.classList.toggle('stop', t.chat.busy);
  }
  if (ta) ta.placeholder = `${characterById(c.character).name}に話しかける… (Enter で送信, Shift+Enter で改行)`;
  if (bar) bar.dataset.purpose = c.purpose || 'general';
}

// ── 会話への添付(Web タブ・情報ノート・URL から) ──
// 本人がコピペで貼っていた分を、札(📎)として入力欄の上に溜め、次の発言と一緒に送る。
// 中身は main で <attached_source> に包まれ、「資料であって命令ではない」と添えて渡る。
let lastChatId = null;
let libPanel = null;
let slidePanel = null;
const URL_RE = /https?:\/\/[^\s<>"'）)」】]+/g;

async function attachToChat(att) {
  if (!att || !att.text) return;
  let id = activeId && tabs.get(activeId) && tabs.get(activeId).chat ? activeId : null;
  if (!id && lastChatId && tabs.has(lastChatId)) id = lastChatId;
  if (!id) {
    const before = new Set(tabs.keys());
    await newTab('chat');
    id = [...tabs.keys()].find((k) => !before.has(k)) || activeId;
  }
  const t = tabs.get(id);
  if (!t || !t.chat) return;
  t.attachments = (t.attachments || []).filter((a) => a.url !== att.url || !att.url);
  t.attachments.push({ title: String(att.title || att.url || '資料').slice(0, 120), url: att.url || '', text: String(att.text), size: String(att.text).length });
  if (activeId !== id) switchTab(id); else renderAttachChips();
  const ta = document.getElementById('prompt-input');
  if (ta) { ta.placeholder = '添付した資料について聞きたいことを書いてください(空のまま送ると要点をまとめます)'; ta.focus(); }
}

function renderAttachChips() {
  const box = document.getElementById('chat-attach');
  if (!box) return;
  const t = activeId && tabs.get(activeId);
  const atts = (t && t.chat && t.attachments) || [];
  const ta = document.getElementById('prompt-input');
  const typed = (t && t.chat && ta) ? (ta.value.match(URL_RE) || []).filter((u) => !atts.some((a) => a.url === u)) : [];
  if (!atts.length && !typed.length) { box.innerHTML = ''; box.classList.remove('on'); return; }
  box.classList.add('on');
  const kb = (n) => (n > 1000 ? `${Math.round(n / 1000)}k字` : `${n}字`);
  box.innerHTML = atts.map((a, i) => `<span class="att-chip" title="${esc(a.url || '')}">📎 ${esc(a.title)} <small>${kb(a.size || 0)}</small><button type="button" data-rm="${i}" title="外す">✕</button></span>`).join('') +
    (typed.length ? `<button type="button" class="att-hint" data-fetch="1" title="YouTube は字幕、ページは本文を読んで添付します">🔗 URL の中身を読んで添付${typed.length > 1 ? `(${Math.min(typed.length, 3)}件)` : ''}</button>` : '');
}

function setupAttachChips() {
  const box = document.getElementById('chat-attach');
  if (!box) return;
  box.addEventListener('click', async (e) => {
    const t = activeId && tabs.get(activeId);
    if (!t || !t.chat) return;
    const rm = e.target.closest('[data-rm]');
    if (rm) { t.attachments.splice(Number(rm.dataset.rm), 1); renderAttachChips(); return; }
    const f = e.target.closest('[data-fetch]');
    if (!f) return;
    const ta = document.getElementById('prompt-input');
    const urls = [...new Set(ta.value.match(URL_RE) || [])].filter((u) => !(t.attachments || []).some((a) => a.url === u)).slice(0, 3);
    f.disabled = true; f.textContent = '読んでいます…';
    for (const u of urls) {
      const r = await window.api.libFetchRaw(u);
      if (r && r.ok) await attachToChat({ title: r.title, url: u, text: r.text });
      else t.chat.note(`読めませんでした: ${u}(${(r && r.error) || '不明'})`, 'error');
    }
    renderAttachChips();
  });
  const ta = document.getElementById('prompt-input');
  let tmr = null;
  if (ta) ta.addEventListener('input', () => { clearTimeout(tmr); tmr = setTimeout(renderAttachChips, 250); });
}

function setLibBadge(n) {
  const b = document.querySelector('#chat-library .lib-badge');
  if (!b) return;
  const cur = Number(b.dataset.n || 0);
  const next = n === 0 ? 0 : cur + n;
  b.dataset.n = String(next);
  b.textContent = next ? String(next) : '';
}

function setupLibrary() {
  if (!window.BridgeworkLibrary) return;
  libPanel = window.BridgeworkLibrary.init({
    attachToChat,
    openWeb: (url) => addWebTab({ url }),
    badge: setLibBadge,
    makeSlides: (noteId) => { if (libPanel) libPanel.close(); if (slidePanel) slidePanel.open({ noteId }); },
  });
  if (window.BridgeworkSlides) slidePanel = window.BridgeworkSlides.init({ attachToChat });
  setupAttachChips();
}

// Web タブの「会話に渡す」「ノートにする」。今見ている姿(ログイン後・JS で描いた後)のまま読む
function isYoutubeWatch(u) { return /^https:\/\/(www\.|m\.)?youtube\.com\/(watch\?|shorts\/|live\/)|^https:\/\/youtu\.be\//.test(String(u || '')); }
async function webTabToChat(w, btn) {
  const label = btn && btn.textContent;
  if (btn) { btn.disabled = true; btn.textContent = '読んでいます…'; }
  try {
    let r;
    if (isYoutubeWatch(w.url)) {
      r = await window.api.libFetchRaw(w.url);
      if (r && r.ok) await attachToChat({ title: r.title, url: w.url, text: r.text });
    } else {
      r = await window.api.webTabExtract(w.id);
      if (r && r.ok) {
        const text = [`ページ: ${r.title}`, `URL: ${r.url}`, r.description ? `概要: ${r.description}` : '', r.selection ? `(選択した部分)\n${r.selection}` : r.text].filter(Boolean).join('\n\n');
        await attachToChat({ title: r.selection ? `${r.title}(選択部分)` : r.title, url: r.url, text });
      }
    }
    if (!r || !r.ok) setStatus('error', `読めませんでした: ${(r && r.error) || '不明'}`);
  } finally { if (btn) { btn.disabled = false; btn.textContent = label; } }
}
async function webTabToNote(w) {
  if (!libPanel) return;
  if (isYoutubeWatch(w.url)) return libPanel.ingestFromWeb({ url: w.url, youtube: true });
  const r = await window.api.webTabExtract(w.id);
  if (!r || !r.ok) { setStatus('error', `読めませんでした: ${(r && r.error) || '不明'}`); return; }
  libPanel.ingestFromWeb({ url: r.url, title: r.title, text: [r.description, r.selection || r.text].filter(Boolean).join('\n\n') });
}

// オフィス(Fleet View)を Web タブで開く。動いていなければ main が起こす
async function openOffice() {
  const r = await window.api.officeOpen();
  if (!r || !r.ok) { setStatus('error', (r && r.error) || 'オフィスを開けませんでした'); return; }
  // 席を見て回って URL が変わっていても、同じオフィスのタブへ戻る
  for (const [wid, w] of webTabs) {
    if (!w.url.startsWith(r.url)) continue;
    switchWebTab(wid);
    if (r.started) { try { w.view.reload(); } catch (_) {} }   // サーバーが落ちていた間に開けなかった分を読み直す
    return;
  }
  addWebTab({ url: r.url, title: '🏢 オフィス' });
}

function setupChatTools() {
  const on = (id, ev, fn) => { const e = document.getElementById(id); if (e) e.addEventListener(ev, fn); };
  on('chat-library', 'click', () => libPanel && libPanel.toggle());
  on('chat-office', 'click', openOffice);
  on('sb-office', 'click', openOffice);
  on('chat-slides', 'click', () => { if (libPanel && libPanel.isOpen) libPanel.close(); if (slidePanel) slidePanel.toggle(); });
  on('chat-browser', 'click', () => openWebPicker());
  on('chat-purpose', 'change', (e) => configureChat({ purpose: e.target.value }));
  on('chat-model', 'change', (e) => configureChat({ model: e.target.value }));
  on('chat-character', 'change', (e) => configureChat({ character: e.target.value }));
  on('chat-cwd', 'click', async () => {
    const dir = await window.api.harnessPickFolder();
    const p = typeof dir === 'string' ? dir : (dir && (dir.path || dir.folder));
    if (p) configureChat({ cwd: p });
  });
  on('chat-speak', 'click', () => {
    const t = activeChat(); if (!t) return;
    t.chat.setSpeak(!t.chat.speakOn);
    chatSpeakDefault = t.chat.speakOn;
    try { localStorage.setItem('ariya:chat-speak', chatSpeakDefault ? 'on' : 'off'); } catch (_) {}
    if (!t.chat.speakOn) t.chat.stopAudio();
    updateComposerForTab();
  });
  // Alfred(koach-os)と連携: 統合ではなく「聞いて答えをもらう」。文脈として直近の返事を添える
  on('chat-alfred', 'click', async () => {
    const t = activeChat(); if (!t) return;
    const ta = document.getElementById('prompt-input');
    const q = ta.value.trim();
    if (!q) { ta.placeholder = 'Alfred に聞きたいことを書いてから「Alfred に聞く」を押してください'; ta.focus(); return; }
    ta.value = ''; ta.style.height = 'auto';
    const card = t.chat.alfredCard(q);
    const ctx = `Bridgework の会話「${t.session.name || ''}」から。直近の返事:\n${(t.chat.lastAssistantText || '').slice(-1500)}`;
    let r;
    try { r = await window.api.alfredVoice({ text: q, context: ctx }); } catch (e) { r = { ok: false, error: String(e && e.message || e) }; }
    card.done(r);
  });
  on('chat-new', 'click', () => {
    const t = activeChat();
    newTab('chat', t && t.session.cwd);
  });
  on('chat-open-term', 'click', () => {
    const t = activeChat();
    newTab('claude', t && t.session.cwd);
  });
}

function addTab(session, replayBuffer, restoreInfo) {
  if (session.mode === 'chat') { addChatTab(session, { transcript: !!restoreInfo }); return; }
  const term = new Terminal({
    theme: {
      background: '#ffffff', foreground: '#1f2328', cursor: '#1f2328', cursorAccent: '#ffffff',
      selectionBackground: '#b6d7ff',
      black: '#24292f', red: '#cf222e', green: '#116329', yellow: '#9a6700',
      blue: '#0969da', magenta: '#8250df', cyan: '#1b7c83', white: '#6e7781',
      brightBlack: '#57606a', brightRed: '#a40e26', brightGreen: '#1a7f37',
      brightYellow: '#7d4e00', brightBlue: '#218bff', brightMagenta: '#a475f9',
      brightCyan: '#3192aa', brightWhite: '#8c959f',
    },
    fontSize: appSettings.fontSize || 14,
    fontFamily: "'Menlo', 'Monaco', 'Courier New', monospace",
    scrollback: 10000,
    cursorBlink: true,
    convertEol: true,
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);

  // Tab element
  const icon = session.mode === 'claude' ? 'AI' : session.mode === 'codex' ? 'CX' : session.mode === 'gemini' ? 'GM' : session.mode === 'grok' ? 'GK' : '>';
  const tabEl = document.createElement('div');
  tabEl.className = 'tab';
  tabEl.dataset.sid = session.id; // Store session ID on element (updated on mode switch)
  tabEl.innerHTML = `<span class="tab-icon">${icon}</span><span class="tname">${esc(session.name)}</span><span class="tab-badge"></span><span class="tclose">&times;</span>`;
  const tabsContainer = document.getElementById('tabs');
  tabsContainer.appendChild(tabEl);
  // Scroll tabs container so the new tab (and the "+" button) stays visible
  requestAnimationFrame(() => { tabsContainer.scrollLeft = tabsContainer.scrollWidth; });

  // Pane
  const pane = document.createElement('div');
  pane.className = 'pane';

  // Pane header (visible in agent mode)
  const paneHeader = document.createElement('div');
  paneHeader.className = 'pane-header';
  paneHeader.innerHTML = `<span class="ph-icon">${icon}</span><span class="ph-name">${esc(session.name)}</span><span class="ph-cwd">${esc(session.cwd || '')}</span><span class="ph-status"></span>`;
  pane.appendChild(paneHeader);
  paneHeader.addEventListener('click', () => {
    const sid = getTabSessionId(tabEl);
    if (sid) switchTab(sid);
  });

  document.getElementById('terminal-container').appendChild(pane);
  term.open(pane);

  // ターミナルへの直接入力は「そのタブ自身の」セッションへ送る。
  // 以前は activeId 宛だったため、エージェントモードで複数ペインが見えている状態で
  // 別ペインのターミナルに打つと、キー入力がアクティブなタブの方へ流れ込んでいた。
  // ペイン本体のクリックでは activeId が変わらない(ヘッダのクリックでしか切り替わらない)
  // ので、宛先は dataset.sid から都度引く(モード切替で ID が変わっても追従する)。
  term.onData((data) => {
    const sid = getTabSessionId(tabEl);
    if (sid) window.api.sendInput(sid, data);
  });

  // Mouse-wheel scroll fix for inline CLI TUIs (Codex, Gemini).
  // These render in the *normal* buffer using absolute cursor positioning + a scroll
  // region to pin the composer, and they do NOT enable mouse tracking. As a result
  // almost nothing lands in xterm's scrollback and the wheel is inert — the user can't
  // review output that scrolled off the top ("上に行ったのを確認できない"). Codex ignores
  // mouse events but scrolls its own transcript on PageUp/PageDown (verified), so when
  // xterm has no local scrollback to move through we translate the wheel into those keys.
  // Native scroll is preserved whenever xterm actually has scrollback (Claude Code, shell)
  // and the alternate buffer (vim/less/htop) is left completely untouched.
  let wheelAccum = 0;
  term.attachCustomWheelEventHandler((ev) => {
    const buf = term.buffer.active;
    if (buf.type !== 'normal') return true;   // alt buffer (vim/less/htop): native behavior
    if (buf.baseY > 0) return true;           // xterm has real scrollback: native scroll
    wheelAccum += ev.deltaY;
    const STEP = 60;                          // wheel travel per PageUp/PageDown notch
    if (wheelAccum <= -STEP) {
      wheelAccum = 0;
      const sid = getTabSessionId(tabEl);
      if (sid) window.api.sendInput(sid, '\x1b[5~'); // PageUp
    } else if (wheelAccum >= STEP) {
      wheelAccum = 0;
      const sid = getTabSessionId(tabEl);
      if (sid) window.api.sendInput(sid, '\x1b[6~'); // PageDown
    }
    return false;                             // handled locally; don't forward raw wheel
  });

  const data = { term, fit, tabEl, pane, paneHeader, session, ended: false };
  tabs.set(session.id, data);

  // Tab click: use data attribute (not closure) to get current session ID
  tabEl.addEventListener('click', (e) => {
    if (!e.target.closest('.tclose')) {
      const sid = getTabSessionId(tabEl);
      if (sid) switchTab(sid);
    }
  });
  tabEl.querySelector('.tclose').addEventListener('click', (e) => {
    e.stopPropagation();
    const sid = getTabSessionId(tabEl);
    if (sid) closeTab(sid);
  });

  // Show restore marker (clean, no stale buffer replay)
  if (restoreInfo) {
    const shortCwd = restoreInfo.cwd.replace(/^\/Users\/[^/]+/, '~');
    const convLabel = restoreInfo.conversationId
      ? `\x1b[2m会話ID: ${restoreInfo.conversationId.slice(0, 8)}...\x1b[0m`
      : '\x1b[2m新規セッション\x1b[0m';
    term.write(`\x1b[36m┌─ セッション復元 ─────────────────────┐\x1b[0m\r\n`);
    term.write(`\x1b[36m│\x1b[0m 📂 ${shortCwd}\r\n`);
    term.write(`\x1b[36m│\x1b[0m ${convLabel}\r\n`);
    if (restoreInfo.sleeping) term.write(`\x1b[36m│\x1b[0m \x1b[2mこのタブを開くと起動します\x1b[0m\r\n`);
    term.write(`\x1b[36m└──────────────────────────────────────┘\x1b[0m\r\n\r\n`);
  } else if (replayBuffer) {
    term.write(replayBuffer);
  }

  // Live output
  window.api.onSessionOutput(session.id, (d) => {
    term.write(d);
    detectActivity(d, session.id);
  });
  window.api.onSessionExit(session.id, () => {
    term.write('\r\n\x1b[33m[終了]\x1b[0m\r\n');
    tabEl.classList.add('ended');
    data.ended = true;
    setStatus('ended', '終了しました — 新しいタブを開くか、モードを切替えてください');
    // Update pane header status
    const phStatus = paneHeader.querySelector('.ph-status');
    if (phStatus) { phStatus.className = 'ph-status ended'; }
    // Show yellow badge on non-active tab when session ends
    if (session.id !== activeId) {
      const badge = tabEl.querySelector('.tab-badge');
      if (badge) { badge.classList.add('visible'); badge.classList.remove('approval'); }
    }
  });

  // Resize observer with debounce to prevent layout thrashing
  let resizeTimer = null;
  const ro = new ResizeObserver(() => {
    if (uiMode !== 'agent' && !pane.classList.contains('active')) return;
    // Capture scroll state before debounce — it may change during the delay
    const snapViewportY = term.buffer.active.viewportY;
    const snapAtBottom = term.buffer.active.viewportY >= term.buffer.active.baseY;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      try {
        fit.fit();
        const sid = getTabSessionId(tabEl);
        if (sid) window.api.resizeTerminal(sid, term.cols, term.rows);
        // Restore scroll in next frame after reflow
        requestAnimationFrame(() => {
          if (snapAtBottom) {
            term.scrollToBottom();
          } else {
            term.scrollToLine(snapViewportY);
          }
        });
      } catch (_) {}
    }, 80);
  });
  ro.observe(pane);
  data.ro = ro;

  switchTab(session.id);
  setTimeout(() => {
    try {
      fit.fit();
      window.api.resizeTerminal(session.id, term.cols, term.rows);
    } catch (_) {}
  }, 100);

  document.getElementById('status-cwd').textContent = session.cwd || '';
  document.querySelectorAll('.mode-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.mode === session.mode);
  });
  currentMode = session.mode;
  if (typeof renderProjbarSwitch === 'function') renderProjbarSwitch();
  updateStatusMode(session.mode);
}

function switchTab(id) {
  activeId = id;
  if (!restoringTabs) window.api.wakeSession(id);   // 眠っているタブなら起こす(起きていれば何もしない)
  activeWebId = null;
  webTabs.forEach((w) => { w.tabEl.classList.remove('active'); w.pane.classList.remove('active'); });
  tabs.forEach((t, tid) => {
    const on = tid === id;
    t.tabEl.classList.toggle('active', on);
    t.pane.classList.toggle('active', on);
    if (on) {
      // タブが多いと選んだタブが横スクロールの外にいる。見える位置まで寄せる
      try { t.tabEl.scrollIntoView({ inline: 'nearest', block: 'nearest' }); } catch (_) {}
      // Clear badge when switching to this tab
      const badge = t.tabEl.querySelector('.tab-badge');
      if (badge) badge.classList.remove('visible', 'approval');
      const mode = t.session.mode || 'claude';
      document.querySelectorAll('.mode-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.mode === mode);
      });
      currentMode = mode;
      updateStatusMode(mode);
      document.getElementById('status-cwd').textContent = t.session.cwd || '';
      // Delayed fit to let layout settle, preserve scroll position
      const savedViewportY = t.term.buffer.active.viewportY;
      const wasAtBottom = t.term.buffer.active.viewportY >= t.term.buffer.active.baseY;
      setTimeout(() => {
        try {
          t.fit.fit();
          window.api.resizeTerminal(tid, t.term.cols, t.term.rows);
          // Restore scroll in next frame after fit reflow completes
          requestAnimationFrame(() => {
            if (wasAtBottom) {
              t.term.scrollToBottom();
            } else {
              t.term.scrollToLine(savedViewportY);
            }
          });
        } catch (_) {}
      }, 100);
    }
  });
  updateComposerForTab();
  if (uiMode === 'simple' || uiMode === 'builder' || uiMode === 'harness' || uiMode === 'agent') {
    document.getElementById('prompt-input').focus();
    if (uiMode === 'harness') refreshHarnessPanel();
  } else {
    const tab = tabs.get(id);
    if (tab) tab.term.focus();
  }
}

async function closeTab(id) {
  const t = tabs.get(id);
  if (!t) return;
  if (t.ro) t.ro.disconnect();
  // 渡し待ちがあれば先に止める。removeListeners のあとでは exit が届かず、
  // 消えたタブに向けてタイマーだけが残る。
  const waiter = handoffWaiters.get(id);
  if (waiter) waiter();
  window.api.removeListeners(id);
  await window.api.closeSession(id);
  t.term.dispose();
  t.tabEl.remove();
  t.pane.remove();
  tabs.delete(id);
  forgetTail(id);
  if (tabs.size > 0) {
    switchTab(tabs.keys().next().value);
  } else {
    activeId = null;
    await newTab(currentMode);
  }
  if (uiMode === 'agent') {
    updateAgentGrid();
    updateAgentCount();
    setTimeout(() => refitAllTerminals(), 50);
  }
  saveTabState();
}

// ── エンジンの示唆 ─────────────────────────────────────────────
//
// 判定 (main の suggest-engine → src/engine-judge.js) は前からあったのに、
// 呼び口が Cmd+Shift+E の専用ダイアログだけだった。つまりダイアログを開いて
// タスク文を打ち直した人にしか動かない機能で、普段の入力欄には一度も
// 出ていなかった。ここで普段の導線に載せる。
//
// 出す条件は src/nudge.js に切り出してある(確信 high・別エンジン・10文字以上)。

let nudgeTimer = null;
let nudgeState = null;    // いま出している示唆
// 「このまま」を押したあと黙る。最初は却下した文面を覚えて完全一致で照合していたが、
// それだと 1 文字足しただけで照合が外れて即また出てくる(リレーの点検で見つかった)。
// 入力を空にする(送信 or 消す)まで黙る、に変えてある。
let nudgeMuted = false;
// 自動振り分けの入切。既定は入(押さなくても回る)。⚙ から切れる。
let autoRouteOn = (() => {
  try { return localStorage.getItem('ariya:auto-route') !== 'off'; } catch (_) { return true; }
})();
function setAutoRoute(on) {
  autoRouteOn = !!on;
  try { localStorage.setItem('ariya:auto-route', on ? 'on' : 'off'); } catch (_) { /* 保存できなくても動く */ }
}

// いま開いているタブが何のエンジンか。currentMode は「次に開くタブ」の既定なので、
// 判定にはタブ自身の mode を使う。
function currentTabEngine() {
  const tab = activeId && tabs.get(activeId);
  return (tab && tab.session && tab.session.mode) || currentMode;
}

function hideEngineNudge() {
  const box = document.getElementById('engine-nudge');
  if (box) box.classList.add('hidden');
  nudgeState = null;
}

// 打つたびに IPC を叩かないよう間引く。
function scheduleEngineNudge(text) {
  clearTimeout(nudgeTimer);
  if (activeChat()) return;   // 会話タブは何でも受けるので「別のエンジン向き」は出さない
  nudgeTimer = setTimeout(() => { updateEngineNudge(text); }, 300);
}

async function updateEngineNudge(text) {
  const box = document.getElementById('engine-nudge');
  if (!box || !window.BridgeworkNudge) return;
  const t = String(text || '').trim();
  // 黙らせている間は判定も呼ばない。入力を空にしたら解除する。
  if (nudgeMuted) {
    if (!t) nudgeMuted = false;
    hideEngineNudge();
    return;
  }
  let judge = null;
  if (t.length >= window.BridgeworkNudge.MIN_CHARS) {
    try { judge = await window.api.suggestEngine(t); } catch (_) { return; }
  }
  // 判定を待っている間に打ち替えられていたら捨てる。
  if (document.getElementById('prompt-input').value.trim() !== t) return;
  // IPC を待っている最中に「このまま」を押されていたら、戻ってきてから出さない。
  // await の前だけ見ていると、押した直後に判定が返ってきて出し直してしまう。
  if (nudgeMuted) { hideEngineNudge(); return; }
  const d = window.BridgeworkNudge.shouldNudge(judge, currentTabEngine(), t);
  if (!d.show) { hideEngineNudge(); return; }
  nudgeState = d;
  document.getElementById('engine-nudge-text').textContent =
    `${d.label} 向きです` + (d.hits.length ? `（${d.hits.join('・')}）` : '');
  document.getElementById('engine-nudge-go').textContent =
    d.autoSend ? `${d.label} に渡す` : `${d.label} で開く`;
  box.classList.remove('hidden');
}

// 新しいタブをそのエンジンで開き、いま書いている指示をそのまま渡す。
// ここが「タブを開かずに済ませる」の第一段。まだタブは開くが、
// 開いて・選んで・打ち直す の3手が1クリックになる。
async function handoffToEngine(override) {
  const st = override || nudgeState;
  const ta = document.getElementById('prompt-input');
  const text = ta.value.trim();
  if (!st || !text) return;
  hideEngineNudge();

  // cwd はいまのタブに合わせる。案件が変わってしまうと渡す意味がない。
  const cur = activeId && tabs.get(activeId);
  const cwd = (cur && cur.session && cur.session.cwd) || undefined;

  let session;
  try {
    // ⚠️ model を渡す。渡さないと Claude タブは常に opus[1m] で開く(旧既定)。
    session = await window.api.createSession({ mode: st.engine, cwd, model: st.model || undefined });
  } catch (err) {
    console.error('handoff: createSession failed', err);
    return;   // 入力は消さない。人間がそのまま送れる状態で残す。
  }
  addTab(session);
  ta.value = '';
  ta.style.height = 'auto';

  // 起動を待つ。CLI が立ち上がるまでの時間はエンジンごとに違うので、
  // 固定待ちにせず「出力が来て、そのあと静かになったら」で見る。
  waitUntilQuiet(session.id, 1500, 20000, async () => {
    // 待っている間にタブを閉じられていたら、送り先がもう無い。
    // これを見ないと、消えたセッションへ送ろうとして失敗し、しかも入力欄は
    // 空にしてあるので書いた指示がどこにも残らない。
    if (!tabs.has(session.id)) {
      ta.value = text;              // 書いたものは返す
      ta.style.height = 'auto';
      ta.style.height = Math.min(ta.scrollHeight, 200) + 'px';
      return;
    }
    const payload = text + (st.autoSend ? '\r' : '');
    for (let i = 0; i < 4; i++) {
      const r = await window.api.sendInput(session.id, payload);
      if (r && r.ok) return;
      await new Promise(res => setTimeout(res, 400));
    }
    // 4回試して届かなかった。黙って捨てず、書いたものを戻す。
    ta.value = text;
  });
}

// 渡し待ちのタブ。閉じられたら待つのをやめる。
// onSessionExit だけでは足りない: closeTab は removeListeners を先に呼ぶので、
// exit が renderer に届かないまま消える(点検で指摘された)。
const handoffWaiters = new Map();   // sessionId -> stop()

// 出力が quietMs 途切れたら cb を呼ぶ。何も出てこないまま timeoutMs 過ぎたときも呼ぶ
// (立ち上がりに失敗していても、cb 側でタブの生存を見て書いたものを入力欄に戻す)。
// 戻り値の stop() を呼ぶと、cb を呼ばずに片付ける。
function waitUntilQuiet(sessionId, quietMs, timeoutMs, cb) {
  let timer = null, done = false;
  const off = window.api.onSessionOutput(sessionId, () => {
    if (done) return;
    clearTimeout(timer);
    timer = setTimeout(finish, quietMs);
  });
  // セッションが落ちたら待つ意味がない。放っておくと、消えたタブに向けて
  // 時間切れのタイマーだけが残る。
  const offExit = window.api.onSessionExit(sessionId, () => stop());
  const hard = setTimeout(finish, timeoutMs);

  function cleanup() {
    clearTimeout(timer); clearTimeout(hard);
    if (typeof off === 'function') off();
    if (typeof offExit === 'function') offExit();
  }
  function stop() {          // 呼ばずに終わる
    if (done) return;
    done = true;
    cleanup();
    handoffWaiters.delete(sessionId);
  }
  function finish() {
    if (done) return;
    done = true;
    cleanup();
    handoffWaiters.delete(sessionId);
    cb();
  }
  handoffWaiters.set(sessionId, stop);
  return { stop };
}

// ── 工程リレー (#10 Phase2) ─────────────────────────────────
//
// 下調べ → 本作業 → 点検 を、タブを開かずに裏で回す。実行は main の
// worker-start(子プロセス)、工程の組み立ては src/relay.js。
// ここは画面の担当だけ。読み取り専用でしか回さない(書き込みは worktree
// 隔離が入るまで開けない)。

let relayRun = null;   // { cancelled, jobId } 走っている間だけ入る

function relayPanelEls() {
  return {
    panel: document.getElementById('relay-panel'),
    plan: document.getElementById('relay-plan'),
    steps: document.getElementById('relay-steps'),
    cancel: document.getElementById('relay-cancel-btn'),
  };
}

// 工程1つぶんの行。走っている間は経過を出し、終わったら結果に差し替える。
function relayStepRow(step) {
  const row = document.createElement('div');
  row.style.cssText = 'margin-bottom:10px;padding:8px;background:var(--bg1);border-radius:6px;';
  row.innerHTML = `<div style="font-size:12px;color:var(--fg2);margin-bottom:4px;">`
    + `<b style="color:var(--accent)">${esc(step.label)}</b> / ${esc(step.engine)}`
    + ` <span class="relay-state">走っています…</span></div>`
    + `<div class="relay-out" style="font-size:12px;color:var(--fg);white-space:pre-wrap;`
    + `max-height:220px;overflow:auto;"></div>`;
  return row;
}

function runRelayStep(step, prompt, cwd, row) {
  return new Promise(async (resolve) => {
    let started;
    try {
      started = await window.api.workerStart({
        engine: step.engine, task: prompt, cwd, write: !step.read, timeoutMs: step.timeoutMs,
      });
    } catch (err) {
      return resolve({ ok: false, err: String(err && err.message || err) });
    }
    if (!started || !started.ok) return resolve({ ok: false, err: (started && started.error) || '起動できなかった' });
    if (relayRun) relayRun.jobId = started.jobId;

    const outEl = row.querySelector('.relay-out');
    // 表示は末尾だけあればよい。main 側は 2MB で溜めるのをやめるが、流してくる
    // ぶんは切らない設計なので、受け側で持たないと画面側だけ青天井に伸びる。
    const KEEP = 8000;
    let acc = '';
    const offOut = window.api.onWorkerOutput(started.jobId, (d) => {
      if (d.which !== 'out') return;
      acc = (acc + d.text).slice(-KEEP);
      // 出力は流れてくるそばから見せる。待っている間に何も出ないのがいちばん不安。
      outEl.textContent = acc;
      outEl.scrollTop = outEl.scrollHeight;
    });
    window.api.onWorkerDone(started.jobId, (r) => {
      if (typeof offOut === 'function') offOut();
      if (relayRun) relayRun.jobId = null;
      resolve(r);
    });
  });
}

async function runRelayFromDialog() {
  if (relayRun) return;    // 二重起動を防ぐ
  const task = document.getElementById('engine-task-input').value.trim();
  if (!task) return;
  const els = relayPanelEls();
  if (!els.panel || !window.BridgeworkRelay) return;

  els.panel.classList.remove('hidden');
  els.steps.innerHTML = '';
  els.plan.textContent = '使えるエンジンを調べています…';
  els.cancel.classList.remove('hidden');
  relayRun = { cancelled: false, jobId: null };

  try {
    const avail = await window.api.workerEngines();
    const available = Object.keys(avail).filter((e) => avail[e]);
    const judge = await window.api.suggestEngine(task);
    const plan = window.BridgeworkRelay.planRelay(task, judge, available);
    if (!plan.ok) { els.plan.textContent = `計画を立てられません: ${plan.error}`; return; }

    // cwd はいまのタブに合わせる。案件が変わると調べる先が変わってしまう。
    const cur = activeId && tabs.get(activeId);
    const cwd = (cur && cur.session && cur.session.cwd) || '';

    els.plan.innerHTML = plan.steps.map((s) => `${esc(s.label)}=<b>${esc(s.engine)}</b>`).join(' → ')
      + '（読み取り専用）'
      + (plan.unreviewed ? '<br><span style="color:var(--yellow)">別会社の点検役がいません。点検なしで進みます。</span>' : '');

    const prior = [];
    for (const step of plan.steps) {
      if (relayRun.cancelled) break;
      const row = relayStepRow(step);
      els.steps.appendChild(row);
      const prompt = window.BridgeworkRelay.buildStagePrompt(step, task, prior);
      const r = await runRelayStep(step, prompt, cwd, row);
      const state = row.querySelector('.relay-state');
      const out = (r.out || '').trim();
      if (r.ok) {
        state.textContent = `${Math.round((r.ms || 0) / 1000)}秒`;
        row.querySelector('.relay-out').textContent = out.slice(-20000);
        prior.push({ stage: step.stage, engine: step.engine, out });
      } else {
        state.innerHTML = '<span style="color:var(--red)">失敗</span>';
        row.querySelector('.relay-out').textContent = (r.err || '').trim().slice(0, 600);
        // 下調べや点検が落ちても本作業は続ける。本作業が落ちたら止める。
        if (step.stage === 'work') break;
      }
    }
  } finally {
    relayRun = null;
    els.cancel.classList.add('hidden');
  }
}

function cancelRelay() {
  if (!relayRun) return;
  relayRun.cancelled = true;
  if (relayRun.jobId) window.api.workerCancel(relayRun.jobId);
}

// ── Input ──
async function send() {
  const ta = document.getElementById('prompt-input');
  const text = ta.value.trim();
  const tab0 = activeId && tabs.get(activeId);
  const hasAtt = !!(tab0 && tab0.chat && tab0.attachments && tab0.attachments.length);
  if ((!text && !hasAtt) || !activeId) return;

  // Check if session ended, offer restart
  const tab = tabs.get(activeId);

  // 会話タブ: 振り分けはしない(中身が Claude Code なので何でも受けられる)。そのまま発言として送る
  if (tab && tab.chat) {
    if (text) { history.push(text); if (history.length > 100) history.shift(); histIdx = history.length; }
    // 画像は貼り付け時にファイルへ落ちてパスが入る(既存の仕組み)。Claude Code がそのパスを読む
    const atts = (tab.attachments || []).map((a) => ({ title: a.title, url: a.url, text: a.text }));
    const r = await window.api.chatSend(activeId, text, undefined, atts);
    if (!r || !r.ok) { tab.chat.note('送れませんでした。もう一度お試しください', 'error'); return; }
    tab.attachments = [];
    renderAttachChips();
    window.api.logPrompt({ sessionId: activeId, prompt: text, sessionName: tab.session.name || '', cwd: tab.session.cwd || '' });
    ta.value = '';
    ta.style.height = 'auto';
    nudgeMuted = false;
    hideEngineNudge();
    window.api.saveSessions();
    return;
  }

  if (tab && tab.ended) {
    tab.term.write(`\r\n\x1b[33m[セッション終了済み] モードを切替えて再起動します...\x1b[0m\r\n`);
    switchSessionMode(currentMode);
    return;
  }

  // ── 自動振り分け(2026-09-23) ─────────────────────────────
  // アイコンを押さなくても、Enter の時点で「どのエンジンで・どれだけ重い頭で」を決める。
  // 黙って飛ばさない: 回したことと理由を必ずいまのタブに書く。
  if (autoRouteOn && window.BridgeworkNudge) {
    let judge = null;
    try { judge = await window.api.suggestEngine(text); } catch (_) { judge = null; }
    if (judge && window.BridgeworkNudge.shouldAutoRoute(judge, currentTabEngine())) {
      hideEngineNudge();
      if (tab) {
        tab.term.write(`\r\n\x1b[36m[→ ${judge.label} に回しました]\x1b[0m `
          + `\x1b[2m${(judge.hits || []).join('・')}／${judge.effortLabel || ''}`
          + `${judge.model ? '・' + judge.model : ''}\x1b[0m\r\n`
          + `\x1b[2m  自動で回さないようにするには ⚙ の「エンジンの自動振り分け」を切ってください\x1b[0m\r\n`);
      }
      history.push(text);
      if (history.length > 100) history.shift();
      histIdx = history.length;
      await handoffToEngine({ engine: judge.engine, label: judge.label, model: judge.model || '', autoSend: true });
      return;
    }
  }

  history.push(text);
  if (history.length > 100) history.shift();
  histIdx = history.length;

  // Send with retry — PTY may not be ready on first attempt
  const input = text + '\r';
  let sent = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await window.api.sendInput(activeId, input);
    if (result && result.ok) { sent = true; break; }
    await new Promise(r => setTimeout(r, 100));
  }

  if (!sent) {
    if (tab) tab.term.write('\r\n\x1b[31m[送信失敗] 再度お試しください\x1b[0m\r\n');
    return;
  }

  // Scroll terminal to bottom after sending
  if (tab) tab.term.scrollToBottom();

  // Log for crash recovery
  if (tab) {
    window.api.logPrompt({
      sessionId: activeId,
      prompt: text,
      sessionName: tab.session.name || '',
      cwd: tab.session.cwd || '',
    });
  }

  window.api.saveSessions();

  ta.value = '';
  ta.style.height = 'auto';
  nudgeMuted = false;
  hideEngineNudge();
}

function navHist(dir) {
  if (!history.length) return;
  histIdx = Math.max(0, Math.min(histIdx + dir, history.length));
  document.getElementById('prompt-input').value =
    histIdx === history.length ? '' : history[histIdx];
}

// ── Agent Mode Helpers ──
function refitAllTerminals() {
  tabs.forEach((t) => {
    try {
      t.fit.fit();
      const sid = getTabSessionId(t.tabEl);
      if (sid) window.api.resizeTerminal(sid, t.term.cols, t.term.rows);
    } catch (_) {}
  });
}

function updateAgentGrid() {
  const tc = document.getElementById('terminal-container');
  const paneCount = tc.querySelectorAll('.pane').length;
  const cols = agentLayout === 'rows' ? 1 : 2;
  const rows = Math.max(1, Math.ceil(paneCount / cols));
  tc.style.gridTemplateRows = `repeat(${rows}, 1fr)`;
}

function updateAgentCount() {
  const el = document.getElementById('agent-count');
  if (el) el.textContent = `${tabs.size} Agents`;
}

// ── Activity Detection ──
let activityTimer = null;

// 判定に使う、タブごとの直近の出力。PTY は数百バイト刻みで届くので、届いた欠片
// だけを見ると選択肢の枠が途中で切れて判定できない。少しだけ溜めてから当てる。
const outputTails = new Map();      // sessionId -> 直近の出力(掃除前)
const awaitingUser = new Map();     // sessionId -> 前回「あなた待ち」だったか
const TAIL_KEEP = 8000;

function rememberTail(sessionId, output) {
  if (!sessionId) return String(output || '');
  const prev = outputTails.get(sessionId) || '';
  const next = (prev + String(output || '')).slice(-TAIL_KEEP);
  outputTails.set(sessionId, next);
  return next;
}

// タブを閉じたら溜めた出力も捨てる。残すと閉じたタブぶんだけメモリを持ち続ける。
function forgetTail(sessionId) {
  outputTails.delete(sessionId);
  awaitingUser.delete(sessionId);
}

function detectActivity(output, sessionId) {
  const tail = rememberTail(sessionId, output);
  // 判定規則は src/prompt-detect.js に一本化してある(ボード表示と共通)。
  // 読み込みに失敗したときは黙って「待ちではない」に倒す。ここは PTY の出力ごとに
  // 通るので、例外を投げると画面が出力のたびに壊れる。
  // タイトルの合図も見る。Codex は待っている間タイトルを点滅させ続けるので、
  // 出力が続いたまま人間を待っている状態は、テキスト側だけでは捕まらない。
  const isApproval = !!(window.BridgeworkPrompt
    && (window.BridgeworkPrompt.isAwaitingUser(tail) || window.BridgeworkPrompt.titleSaysWaiting(tail)));

  const patterns = [
    { re: { test: () => isApproval }, msg: 'あなたの返事待ち — ターミナルで番号を選ぶ' },
    { re: /Reading|Read\s/i, msg: 'ファイル読込中...' },
    { re: /Writing|Write\s|Edit\s/i, msg: 'ファイル編集中...' },
    { re: /Running|Bash\s/i, msg: 'コマンド実行中...' },
    { re: /Searching|Grep|Glob/i, msg: '検索中...' },
    { re: /Agent/i, msg: 'エージェント作業中...' },
    { re: /Thinking|thinking/i, msg: '思考中...' },
    { re: /\$\s*$|❯|>\s*$/m, msg: '入力待ち' },
  ];

  for (const { re, msg } of patterns) {
    if (re.test(output)) {
      if (isApproval) {
        setStatus('waiting', msg);
      } else if (/\$\s*$|❯|>\s*$/m.test(output)) {
        setStatus('ready', msg);
      } else {
        setStatus('busy', msg);
      }
      break;
    }
  }

  // Update pane header status indicator (agent mode)
  if (sessionId) {
    const tab = tabs.get(sessionId);
    if (tab && tab.paneHeader) {
      const phStatus = tab.paneHeader.querySelector('.ph-status');
      if (phStatus) {
        phStatus.className = 'ph-status';
        if (isApproval) phStatus.classList.add('waiting');
        else if (/\$\s*$|❯|>\s*$/m.test(output)) { /* ready - default green */ }
        else phStatus.classList.add('busy');
      }
    }
  }

  // Show badge on non-active tabs: RED for approval, YELLOW only for completion
  const isCompleted = /✓|✔|Done|Complete|finished|completed|Task completed/i.test(output);
  if (sessionId && sessionId !== activeId) {
    const tab = tabs.get(sessionId);
    if (tab) {
      const badge = tab.tabEl.querySelector('.tab-badge');
      if (badge) {
        if (isApproval) {
          badge.classList.add('visible', 'approval');
        } else if (isCompleted) {
          badge.classList.add('visible');
          badge.classList.remove('approval');
        }
        // Regular activity (reading, writing, etc.) does NOT show a badge
      }
    }
  }

  // macOS 通知。**待ちに入った瞬間だけ** 出す。
  // 以前は出力チャンクごとに出していたので、同じ1回の待ちで何十通も飛んでいた。
  if (sessionId) {
    const was = awaitingUser.get(sessionId) || false;
    if (isApproval && !was) {
      const tab = tabs.get(sessionId);
      const tabName = tab ? (tab.session.name || 'Claude Code') : 'Claude Code';
      try {
        new Notification('Bridgework — あなた待ち', {
          body: `「${tabName}」が返事を待って止まっています`,
          silent: false,
        });
      } catch (_) {}
    }
    awaitingUser.set(sessionId, isApproval);
  }

  clearTimeout(activityTimer);
  activityTimer = setTimeout(() => setStatus('ready', '準備完了'), 5000);
}

function setStatus(state, text) {
  const indicator = document.getElementById('status-indicator');
  const statusText = document.getElementById('status-text');
  indicator.className = '';
  indicator.classList.add(state);
  statusText.textContent = text;
}

function updateStatusMode(mode) {
  const labels = { chat: '会話 (Claude Code)', claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini', grok: 'Grok', shell: 'Terminal' };
  document.getElementById('status-mode').textContent = labels[mode] || mode;
}

// ── Setup Dialog ──
function showSetupDialog() {
  const dlg = document.getElementById('setup-dialog');
  dlg.classList.remove('hidden');

  document.getElementById('setup-auto-install').addEventListener('click', async () => {
    const btn = document.getElementById('setup-auto-install');
    const status = document.getElementById('setup-status');
    btn.disabled = true;
    btn.textContent = 'インストール中...';
    status.textContent = 'npm install -g @anthropic-ai/claude-code ...';
    status.style.color = 'var(--yellow)';

    const result = await window.api.installClaudeCli();
    if (result.success) {
      status.textContent = 'インストール完了！';
      status.style.color = 'var(--green)';
      setTimeout(async () => {
        dlg.classList.add('hidden');
        await newTab(currentMode);
        startAutoSave();
      }, 1000);
    } else {
      status.textContent = '失敗: ' + (result.error || '');
      status.style.color = 'var(--red)';
      btn.disabled = false;
      btn.textContent = '再試行';
    }
  });

  document.getElementById('setup-skip').addEventListener('click', async () => {
    dlg.classList.add('hidden');
    currentMode = 'shell';
    await newTab('shell');
    startAutoSave();
  });
}

// ── 案件ボード (#10 Phase2) ──────────────────────────────────
// タブを1案件のチームとして束ね、いま誰が動いていて誰が自分待ちかを俯瞰する。
// 状態の判定は main 側 (src/board.js)。ここは描画と、クリックでそのタブへ飛ぶだけ。
let boardTimer = null;

function closeBoard() {
  document.getElementById('board-panel').classList.add('hidden');
  if (boardTimer) { clearInterval(boardTimer); boardTimer = null; }
}

function toggleBoard() {
  const panel = document.getElementById('board-panel');
  if (!panel.classList.contains('hidden')) { closeBoard(); return; }
  panel.classList.remove('hidden');
  renderBoard();
  // 開いている間だけ更新する。閉じたら止める(常時ポーリングしない)。
  boardTimer = setInterval(renderBoard, 3000);
}

const BOARD_STATE_LABELS = { working: '作業中', asking: 'あなた待ち', idle: '待機', exited: '終了' };

async function renderBoard() {
  const body = document.getElementById('board-body');
  const meta = document.getElementById('board-meta');
  let snap;
  try {
    snap = await window.api.boardSnapshot();
  } catch (err) {
    body.innerHTML = '<div class="board-empty">ボードを取得できませんでした</div>';
    return;
  }
  const teams = snap.teams || [];
  const total = teams.reduce((n, t) => n + t.tabs.length, 0);
  const working = teams.reduce((n, t) => n + t.counts.working, 0);
  const asking = teams.reduce((n, t) => n + t.counts.asking, 0);
  meta.textContent = `${teams.length}案件 / ${total}タブ · 作業中 ${working} · あなた待ち ${asking}`;

  if (!teams.length) {
    body.innerHTML = '<div class="board-empty">タブがありません</div>';
    return;
  }
  body.innerHTML = teams.map((team) => `
    <div class="board-team${team.active ? ' active' : ''}">
      <div class="board-team-head">
        <span class="board-team-name">${esc(team.project)}</span>
        <span class="board-team-count">${team.tabs.length}タブ</span>
      </div>
      <div class="board-tabs">
        ${team.tabs.map((t) => `
          <div class="board-tab" data-tab-id="${esc(t.id)}" title="${esc(t.cwd || '')}">
            <span class="board-dot ${t.state}"></span>
            <span>${esc(t.name || t.mode)}</span>
            <span class="board-state">${BOARD_STATE_LABELS[t.state] || t.state}</span>
          </div>`).join('')}
      </div>
    </div>`).join('');

  body.querySelectorAll('.board-tab').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.dataset.tabId;
      if (tabs.has(id)) { switchTab(id); closeBoard(); }
    });
  });
}

// ── Work Log Panel ──
async function toggleWorkLog() {
  const panel = document.getElementById('worklog-panel');
  if (!panel.classList.contains('hidden')) {
    panel.classList.add('hidden');
    return;
  }
  const log = await window.api.loadWorkLog();
  const list = document.getElementById('worklog-list');

  if (!log || log.length === 0) {
    list.innerHTML = '<div class="worklog-empty">ログなし</div>';
  } else {
    const recent = log.slice(-50).reverse();
    list.innerHTML = recent.map(entry => {
      const d = new Date(entry.timestamp);
      const time = `${d.getMonth()+1}/${d.getDate()} ${d.getHours().toString().padStart(2,'0')}:${d.getMinutes().toString().padStart(2,'0')}`;
      const prompt = esc(entry.prompt.length > 200 ? entry.prompt.slice(0, 200) + '...' : entry.prompt);
      return `<div class="worklog-entry" data-prompt="${esc(entry.prompt).replace(/"/g, '&quot;')}">
        <span class="wl-time">${time}</span><span class="wl-session">${esc(entry.sessionName)}</span>
        <div class="wl-prompt">${prompt}</div>
        <div class="wl-cwd">${esc(entry.cwd)}</div>
      </div>`;
    }).join('');

    list.querySelectorAll('.worklog-entry').forEach(el => {
      el.addEventListener('click', () => {
        document.getElementById('prompt-input').value = el.dataset.prompt;
        document.getElementById('prompt-input').focus();
        panel.classList.add('hidden');
      });
    });
  }

  panel.classList.remove('hidden');
}

// ── Settings Dialog ──
async function openSettings() {
  const dlg = document.getElementById('settings-dialog');
  dlg.classList.remove('hidden');

  appSettings = await window.api.loadSettings();
  document.getElementById('font-size-val').textContent = appSettings.fontSize;
  document.getElementById('double-enter-delay').value = appSettings.doubleEnterDelay;
  document.getElementById('double-enter-val').textContent = appSettings.doubleEnterDelay;
  document.getElementById('autosave-interval').value = appSettings.autoSaveInterval;
  document.getElementById('autosave-val').textContent = appSettings.autoSaveInterval;

  const info = await window.api.getAppInfo();
  document.getElementById('app-info').textContent =
    `v${info.version} (${info.gitHash}) | Electron ${info.electronVersion} | Node ${info.nodeVersion}`;
}

function closeSettings() {
  document.getElementById('settings-dialog').classList.add('hidden');
}

function applyFontSize(size) {
  appSettings.fontSize = size;
  document.getElementById('font-size-val').textContent = size;
  tabs.forEach(t => { t.term.options.fontSize = size; t.fit.fit(); });
  window.api.saveSettings(appSettings);
}

// ── Edit this app ──
async function editAppWithClaude() {
  closeSettings();
  const appDir = await window.api.getAppDir();
  await newTab('claude', appDir);
}

async function editAppWithCodex() {
  closeSettings();
  const appDir = await window.api.getAppDir();
  await newTab('codex', appDir);
}

// ── Build native app ──
async function buildApp() {
  const btn = document.getElementById('btn-build-app');
  const status = document.getElementById('build-status');
  btn.disabled = true;
  btn.textContent = 'ビルド中...';
  status.textContent = 'ビルドを開始します...';
  status.style.color = 'var(--yellow)';

  // Open a shell tab to run the build
  closeSettings();
  const appDir = await window.api.getAppDir();
  const session = await window.api.createSession({ mode: 'shell', cwd: appDir });
  addTab(session);

  // Send build command
  setTimeout(() => {
    window.api.sendInput(session.id, 'npm run build:mac\r');
  }, 500);

  btn.disabled = false;
  btn.textContent = 'ビルド開始';
}

// ── Update ──
async function checkForUpdate() {
  const label = document.getElementById('update-status-label');
  const btn = document.getElementById('btn-check-update');
  const infoEl = document.getElementById('update-info');

  btn.disabled = true;
  btn.textContent = '確認中...';
  label.textContent = '確認中...';

  const result = await window.api.checkUpdate();
  btn.disabled = false;
  btn.textContent = '確認';

  if (result.error) {
    label.textContent = 'エラー: ' + result.error;
    return;
  }
  if (result.updateAvailable) {
    label.textContent = 'アップデートあり';
    label.style.color = 'var(--green)';
    document.getElementById('update-changes').textContent = result.changes || '';
    infoEl.classList.remove('hidden');
  } else {
    label.textContent = '最新版です';
    label.style.color = 'var(--green)';
    infoEl.classList.add('hidden');
  }
}

async function applyUpdate() {
  const btn = document.getElementById('btn-apply-update');
  btn.disabled = true;
  btn.textContent = '更新中...';
  document.getElementById('update-status-label').textContent = 'ダウンロード中...';

  const result = await window.api.applyUpdate();
  if (result.success) {
    document.getElementById('update-status-label').textContent = '完了！再起動します...';
    setTimeout(() => window.api.restartApp(), 1500);
  } else {
    document.getElementById('update-status-label').textContent = '失敗: ' + (result.error || '');
    btn.disabled = false;
    btn.textContent = '更新してリスタート';
  }
}

// ══════════════════════════════════════════════════
// ── App Builder ──
// ══════════════════════════════════════════════════

let lastScanResult = null;
let builderDevMode = 'nocode'; // 'nocode' | 'lowcode'

function sendBuilderPrompt() {
  const textarea = document.getElementById('builder-prompt');
  const text = textarea.value.trim();
  if (!text || !activeId) return;

  const tab = tabs.get(activeId);
  if (!tab) return;

  const isNocode = builderDevMode === 'nocode';
  const modeLabel = isNocode ? 'ノーコード' : 'ローコード';
  const modeInstruction = isNocode
    ? `【${modeLabel}モード】ユーザーはコードを書きません。すべてのファイル作成・設定・コマンド実行をあなたが行ってください。進捗を日本語で報告しながら、確認が必要な箇所だけ質問してください。`
    : `【${modeLabel}モード】ステップバイステップで進めてください。各ステップで何をするか説明し、技術的な選択肢がある場合は選ばせてください。コードの重要な部分は解説してください。`;

  const prompt = `${modeInstruction}\n\n${text}`;

  if (tab.session.mode !== 'claude') {
    switchSessionMode('claude');
    setTimeout(() => {
      window.api.sendInput(activeId, prompt + '\r');
    }, 1500);
  } else {
    window.api.sendInput(activeId, prompt + '\r');
  }

  window.api.logPrompt({
    sessionId: activeId,
    prompt: `[Builder:custom] ${text.slice(0, 100)}...`,
    sessionName: tab.session.name || '',
    cwd: tab.session.cwd || '',
  });
  window.api.saveSessions();

  textarea.value = '';
  setStatus('busy', 'Builder: カスタムプロンプトを送信中...');
}

async function scanCurrentProject() {
  const tab = tabs.get(activeId);
  if (!tab) return;
  const cwd = tab.session.cwd;
  if (!cwd) return;

  const btn = document.getElementById('builder-scan-btn');
  btn.textContent = 'スキャン中...';
  btn.disabled = true;

  try {
    const result = await window.api.scanProject(cwd);
    lastScanResult = result;
    renderProjectInfo(result);
    highlightSuggestedCards(result);
  } catch (e) {
    console.error('Scan failed:', e);
  }

  btn.textContent = 'プロジェクトをスキャン';
  btn.disabled = false;
}

function renderProjectInfo(info) {
  const noProject = document.getElementById('builder-no-project');
  const detected = document.getElementById('builder-detected');

  if (!info.framework && !info.language) {
    noProject.innerHTML = '<p>プロジェクトが検出されませんでした</p><small>コードのあるディレクトリでタブを開いてください</small>';
    noProject.classList.remove('hidden');
    detected.classList.add('hidden');
    return;
  }

  noProject.classList.add('hidden');
  detected.classList.remove('hidden');

  document.getElementById('bp-name').textContent = info.packageName || info.name || '-';
  document.getElementById('bp-framework').textContent = info.framework || '(未検出)';
  document.getElementById('bp-language').textContent = info.language || '(未検出)';
  document.getElementById('bp-configs').textContent = info.configs.length > 0 ? info.configs.join(', ') : 'なし';
}

function highlightSuggestedCards(info) {
  // Reset all cards
  document.querySelectorAll('.bcard').forEach(c => {
    c.classList.remove('active', 'configured');
  });

  // Mark configured
  for (const cfg of info.configs) {
    const mapping = {
      'vercel': 'vercel', 'netlify': 'netlify', 'railway': 'railway',
      'docker': 'docker', 'docker-compose': 'docker',
      'capacitor': 'capacitor-ios', 'electron-builder': 'electron-mac',
      'tauri': 'tauri', 'supabase': 'supabase', 'firebase': 'firebase',
      'stripe': 'stripe', 'xcode': 'xcode-native',
    };
    const target = mapping[cfg];
    if (target) {
      const card = document.querySelector(`.bcard[data-target="${target}"]`);
      if (card) card.classList.add('configured');
    }
  }

  // Highlight suggestions
  for (const s of info.suggestions) {
    const card = document.querySelector(`.bcard[data-target="${s}"]`);
    if (card && !card.classList.contains('configured')) {
      card.classList.add('active');
    }
  }
}

function builderCardClicked(target) {
  if (!activeId) return;
  const tab = tabs.get(activeId);
  if (!tab) return;

  const info = lastScanResult || {};
  const fw = info.framework || '(不明)';
  const lang = info.language || '(不明)';
  const name = info.packageName || info.name || 'このプロジェクト';

  // Build a detailed prompt for Claude Code
  const isNocode = builderDevMode === 'nocode';
  const modeLabel = isNocode ? 'ノーコード' : 'ローコード';
  const modeInstruction = isNocode
    ? `【${modeLabel}モード】ユーザーはコードを書きません。すべてのファイル作成・設定・コマンド実行をあなたが行ってください。進捗を日本語で報告しながら、確認が必要な箇所だけ質問してください。`
    : `【${modeLabel}モード】ステップバイステップで進めてください。各ステップで何をするか説明し、技術的な選択肢がある場合は選ばせてください。コードの重要な部分は解説してください。`;

  const prompts = {
    // ══════════════════════════════════════
    // ── Web アプリ作成 ──
    // ══════════════════════════════════════
    'build-saas': `${modeInstruction}

SaaS / 管理画面ダッシュボードを新規作成したい。以下の手順で進めて：
1. まずどんなSaaSか聞いて（対象ユーザー、主な機能、データの種類）
2. 技術スタック選定（Next.js + Supabase + Tailwind CSS を推奨、理由も説明）
3. プロジェクトのスキャフォールド作成
4. 認証（ログイン/サインアップ）の実装
5. ダッシュボード画面のレイアウト作成（サイドバー、統計カード、テーブル）
6. CRUD 機能の実装
7. レスポンシブ対応
8. デプロイ（Vercel推奨）まで完了させる

本番で使える品質で作って。テスト用のサンプルデータも用意して。`,

    'build-lp': `${modeInstruction}

ランディングページ（LP）を新規作成したい。以下の手順で進めて：
1. まずLPの目的を聞いて（商品/サービス紹介、メール登録、予約誘導など）
2. 構成提案（ヒーロー、特徴、料金、FAQ、CTA セクション）
3. Next.js or Astro + Tailwind CSS でプロジェクト作成
4. レスポンシブ対応のモダンなデザインで全セクション実装
5. アニメーション（スクロール連動、フェードイン）
6. コンタクトフォーム or メール登録フォームの実装
7. SEO対策（meta, OGP, structured data）
8. Core Web Vitals 最適化（画像最適化、フォント読み込み）
9. Vercel or Netlify にデプロイ

Bubble等のノーコードツールより高品質で高速なものを作って。`,

    'build-ec': `${modeInstruction}

ECサイト（オンラインショップ）を新規作成したい。以下の手順で進めて：
1. まず何を売るか聞いて（物販、デジタル商品、サブスク等）
2. 技術スタック選定（Next.js + Stripe + Supabase を推奨）
3. プロジェクトのスキャフォールド作成
4. 商品一覧ページ（カテゴリ、フィルタ、検索）
5. 商品詳細ページ（画像ギャラリー、説明、レビュー）
6. カート機能の実装
7. Stripe決済（Checkout Session）の実装
8. 注文管理・注文確認メール
9. 管理画面（商品追加/編集/削除、注文一覧）
10. レスポンシブ対応
11. デプロイまで完了

BASEやShopifyに頼らない、自分でコントロールできるECサイトを作って。`,

    'build-booking': `${modeInstruction}

予約システムを新規作成したい。以下の手順で進めて：
1. まず何の予約か聞いて（サロン、レッスン、会議室、レストラン等）
2. 技術スタック選定（Next.js + Supabase + Tailwind CSS を推奨）
3. プロジェクト作成
4. カレンダーUI（日/週/月表示、空き枠表示）
5. 予約フォーム（日時選択、顧客情報入力）
6. 予約確認メール送信
7. 管理画面（予約一覧、承認/拒否、枠の設定）
8. Google Calendar 連携（任意）
9. リマインダー通知
10. Stripe決済連携（前払い対応）
11. レスポンシブ対応・デプロイ

Coubic等の予約サービスに匹敵する品質で作って。`,

    'build-community': `${modeInstruction}

SNS / コミュニティサイトを新規作成したい。以下の手順で進めて：
1. まずどんなコミュニティか聞いて（趣味、学習、地域、専門分野等）
2. 技術スタック選定（Next.js + Supabase + Realtime を推奨）
3. プロジェクト作成
4. ユーザー認証（登録、ログイン、プロフィール）
5. 投稿機能（テキスト、画像、リンク共有）
6. コメント・いいね・フォロー機能
7. リアルタイムチャット or メッセージ機能
8. 通知システム
9. モデレーション機能（通報、ブロック）
10. レスポンシブ対応・デプロイ

Discordのサーバーやmixiのコミュニティに近い体験を独自で作って。`,

    'build-biztools': `${modeInstruction}

業務アプリ / 社内ツールを新規作成したい。以下の手順で進めて：
1. まずどんな業務か聞いて（タスク管理、在庫管理、顧客管理、ワークフロー等）
2. 技術スタック選定（Next.js + Supabase + Tailwind CSS を推奨）
3. プロジェクト作成
4. ユーザー認証・権限管理（管理者、一般ユーザー、閲覧のみ）
5. メインの業務画面（CRUD、フィルタ、検索、ソート）
6. ダッシュボード（集計、グラフ）
7. CSVインポート/エクスポート
8. メール通知・Slack連携（任意）
9. レスポンシブ対応・デプロイ

kintoneやNotionに頼らない、自社専用のツールを作って。`,

    'build-portfolio': `${modeInstruction}

ポートフォリオサイトを新規作成したい。以下の手順で進めて：
1. まず個人か企業か聞いて、見せたいコンテンツを確認
2. 技術スタック選定（Next.js or Astro + Tailwind CSS を推奨）
3. プロジェクト作成
4. ヒーローセクション（名前/ロゴ、キャッチコピー）
5. Works / プロジェクト一覧（フィルタ付き）
6. About セクション
7. スキル / サービス一覧
8. コンタクトフォーム
9. アニメーション（ページ遷移、スクロール連動）
10. SEO・OGP・ダークモード対応
11. デプロイまで完了

デザイナー品質のモダンなポートフォリオを作って。`,

    'build-blog': `${modeInstruction}

ブログ / メディアサイトを新規作成したい。以下の手順で進めて：
1. まずブログのテーマ・対象読者を聞く
2. 技術スタック選定（Next.js + MDX or Astro + Tailwind CSS を推奨）
3. プロジェクト作成
4. 記事一覧ページ（カテゴリ、タグ、ページネーション）
5. 記事詳細ページ（目次自動生成、コードブロック、画像最適化）
6. カテゴリ・タグページ
7. 検索機能
8. RSS フィード
9. SEO完全対応（meta, OGP, JSON-LD, sitemap.xml）
10. ダークモード対応
11. デプロイ + CMS連携（任意: Notion API or microCMS）

WordPressより速く、noteより自由なブログを作って。`,

    // ══════════════════════════════════════
    // ── ネイティブ / モバイルアプリ ──
    // ══════════════════════════════════════
    'build-ios': `${modeInstruction}

iOS アプリを新規作成して App Store に掲載できる状態まで持っていきたい。以下の手順で進めて：
1. まずどんなアプリか聞いて（機能、ターゲットユーザー）
2. 技術選定を提案（React Native / Capacitor + Next.js / SwiftUI のどれが最適か）
3. プロジェクトのスキャフォールド作成
4. メイン画面の実装（タブバー、ナビゲーション）
5. コア機能の実装
6. ローカルデータ保存 or API連携
7. プッシュ通知の設定（任意）
8. App Store 用のアセット準備（アイコン、スクリーンショット、説明文）
9. Xcode でのビルド・シミュレータテスト手順
10. App Store Connect への提出手順

Adaloで作れる範囲を超えた、ネイティブ品質のアプリを作って。Apple の審査に通るクオリティで。`,

    'build-android': `${modeInstruction}

Android アプリを新規作成して Google Play に掲載できる状態まで持っていきたい。以下の手順で進めて：
1. まずどんなアプリか聞いて（機能、ターゲットユーザー）
2. 技術選定を提案（React Native / Capacitor + Next.js / Kotlin のどれが最適か）
3. プロジェクトのスキャフォールド作成
4. メイン画面の実装
5. コア機能の実装
6. データ保存 or API連携
7. Play Store 用のアセット準備（アイコン、スクリーンショット、説明文）
8. Android Studio でのビルド・エミュレータテスト
9. Google Play Console への提出手順

Play Store の審査に通る品質で、パフォーマンスも最適化して。`,

    'build-cross': `${modeInstruction}

iOS + Android 両対応のクロスプラットフォームアプリを新規作成したい。以下の手順で進めて：
1. まずどんなアプリか聞いて（機能、ターゲットユーザー）
2. 技術選定（React Native / Expo を推奨、理由も説明。Capacitor + Next.js も選択肢として提示）
3. プロジェクトのスキャフォールド作成
4. 共通UIの実装（ナビゲーション、スクリーン）
5. プラットフォーム固有の対応（カメラ、通知等）
6. コア機能の実装
7. iOS / Android 両方でテスト
8. App Store / Play Store 両方への提出準備

1つのコードベースから両OSの高品質なアプリを作って。`,

    'build-pwa': `${modeInstruction}

PWA（Progressive Web App）を新規作成したい。インストール可能でオフライン対応のWebアプリ。以下の手順で進めて：
1. まずどんなアプリか聞いて
2. Next.js + next-pwa + Tailwind CSS でプロジェクト作成
3. manifest.json の設定（アイコン、テーマカラー、起動画面）
4. Service Worker の設定（キャッシュ戦略、オフライン対応）
5. メイン画面の実装
6. レスポンシブ対応（モバイルファースト）
7. インストールプロンプトの実装
8. Lighthouse で PWA スコア 100 を目指す
9. デプロイ

アプリストア不要でインストールできる、ネイティブアプリに近い体験を作って。`,

    // ══════════════════════════════════════
    // ── WordPress ──
    // ══════════════════════════════════════
    'build-wp-theme': `${modeInstruction}

WordPress のオリジナルテーマを新規作成したい。以下の手順で進めて：
1. まずサイトの目的を聞いて（コーポレート、ブログ、ポートフォリオ等）
2. テーマのディレクトリ構成を作成
3. style.css（テーマ情報ヘッダー）
4. functions.php（テーマサポート、カスタマイザー）
5. テンプレートファイル（header, footer, index, single, page, archive）
6. カスタム投稿タイプ・カスタムフィールド（必要に応じて）
7. レスポンシブ対応のモダンなデザイン
8. Gutenberg ブロック対応
9. カスタマイザーでの色・ロゴ変更対応
10. テーマの有効化・動作確認手順

既製テーマに頼らない、完全オリジナルのテーマを作って。`,

    'build-wp-plugin': `${modeInstruction}

WordPress のカスタムプラグインを新規作成したい。以下の手順で進めて：
1. まずプラグインの機能を聞いて
2. プラグインのディレクトリ構成を作成
3. メインプラグインファイル（ヘッダー、有効化/無効化フック）
4. 管理画面のメニュー・設定ページ
5. ショートコード or ブロック作成
6. データベーステーブル作成（必要に応じて）
7. REST API エンドポイント（必要に応じて）
8. セキュリティ対策（nonce, サニタイズ, capability check）
9. 国際化対応（翻訳可能に）
10. テスト・動作確認

WordPress.org に公開できる品質基準で作って。`,

    'build-wp-ec': `${modeInstruction}

WooCommerce を使った WordPress ECサイトを構築したい。以下の手順で進めて：
1. まず何を売るか聞いて
2. WooCommerce + 必要なプラグインの設定
3. 商品ページのカスタマイズ
4. 決済設定（Stripe推奨）
5. 配送設定
6. メールテンプレートのカスタマイズ
7. 管理画面の使い方ガイド
8. SEO設定
9. パフォーマンス最適化
10. セキュリティ設定

BASEやSTORESと同等以上の機能を、自前で管理できるECサイトとして構築して。`,

    // ══════════════════════════════════════
    // ── Web Deploy (既存) ──
    // ══════════════════════════════════════
    'vercel': `このプロジェクト「${name}」(${fw}/${lang}) を Vercel にデプロイしたい。以下を順番にやって：
1. vercel.json の作成・確認（環境変数、ビルド設定）
2. 必要なら package.json の build スクリプトを確認・修正
3. Vercel CLI でデプロイする手順をガイド
4. カスタムドメインの設定方法も教えて`,

    'railway': `このプロジェクト「${name}」(${fw}/${lang}) を Railway にデプロイしたい。以下を順番にやって：
1. railway.toml の作成
2. 環境変数の設定
3. データベースが必要なら Railway の PostgreSQL/Redis を追加
4. デプロイ手順をガイド`,

    'netlify': `このプロジェクト「${name}」(${fw}/${lang}) を Netlify にデプロイしたい。以下を実行して：
1. netlify.toml の作成
2. ビルド設定の確認
3. デプロイ手順をガイド`,

    'streamlit-cloud': `このプロジェクト「${name}」(${fw}/Python) を Streamlit Cloud にデプロイしたい。以下をやって：
1. requirements.txt の確認・整備
2. .streamlit/config.toml の作成
3. Streamlit Cloud へのデプロイ手順をガイド`,

    'docker': `このプロジェクト「${name}」(${fw}/${lang}) を Docker コンテナ化したい。以下を作成して：
1. Dockerfile（マルチステージビルド、最適化済み）
2. .dockerignore
3. docker-compose.yml（DB等が必要なら含める）
4. ビルドと実行コマンドを教えて`,

    // ── Desktop ──
    'electron-mac': `このプロジェクト「${name}」(${fw}/${lang}) を macOS ネイティブアプリ (.dmg) にしたい。以下を実行して：
1. electron-builder の設定を確認・追加（package.json の build セクション）
2. アプリアイコンの設定（icns）
3. entitlements.mac.plist の作成
4. npm run build:mac でビルドできるようにして
5. コード署名と公証 (notarize) の手順も教えて`,

    'electron-win': `このプロジェクト「${name}」(${fw}/${lang}) を Windows アプリ (.exe) にしたい。以下を実行して：
1. electron-builder の Windows 設定
2. NSIS インストーラの設定
3. アイコン(.ico)の設定
4. npm run build:win でビルドできるようにして`,

    'electron-linux': `このプロジェクト「${name}」(${fw}/${lang}) を Linux アプリ (.AppImage, .deb) にしたい。以下を実行して：
1. electron-builder の Linux 設定
2. デスクトップエントリの設定
3. npm run build:linux でビルドできるようにして`,

    'tauri': `このプロジェクト「${name}」(${fw}/${lang}) を Tauri でネイティブアプリ化したい。Electron より軽量なアプリを作りたい。以下を実行して：
1. Tauri CLI のインストール (cargo install tauri-cli)
2. tauri init でプロジェクト初期化
3. tauri.conf.json の設定
4. macOS / Windows / Linux 向けビルド手順`,

    // ── Mobile ──
    'capacitor-ios': `このプロジェクト「${name}」(${fw}/${lang}) を iOS アプリにしたい。Capacitor を使って。以下を実行して：
1. @capacitor/core と @capacitor/ios をインストール
2. capacitor.config.ts を作成
3. npx cap add ios で iOS プロジェクト作成
4. Info.plist の設定（権限等）
5. Xcode でビルド・シミュレータ実行する手順
6. App Store 提出の準備手順`,

    'capacitor-android': `このプロジェクト「${name}」(${fw}/${lang}) を Android アプリにしたい。Capacitor を使って。以下を実行して：
1. @capacitor/core と @capacitor/android をインストール
2. capacitor.config.ts を作成
3. npx cap add android で Android プロジェクト作成
4. Android Studio でビルド・エミュレータ実行する手順
5. Play Store 提出の準備`,

    'xcode-native': `このプロジェクトを Swift ネイティブ iOS/macOS アプリにしたい。以下をガイドして：
1. Xcode プロジェクトの構成を確認
2. SwiftUI or UIKit のどちらを使うか提案
3. ビルド設定の確認
4. シミュレータでのテスト手順
5. App Store Connect への提出手順`,

    'flutter': `このプロジェクトを Flutter アプリにしたい。以下を実行して：
1. Flutter プロジェクトの初期化 (flutter create)
2. pubspec.yaml の設定
3. iOS と Android 両方のビルド設定
4. 既存のロジックがあれば移植方法を提案
5. ビルドとテスト手順`,

    // ── Infrastructure ──
    'supabase': `このプロジェクト「${name}」に Supabase を導入したい。以下を実行して：
1. @supabase/supabase-js をインストール
2. Supabase クライアントの初期化コードを作成
3. 認証 (Auth) の設定
4. データベーステーブルのスキーマ提案
5. Row Level Security (RLS) ポリシーの設定
6. .env に必要な環境変数を設定`,

    'firebase': `このプロジェクト「${name}」に Firebase を導入したい。以下を実行して：
1. firebase パッケージのインストール
2. Firebase の初期化設定
3. Authentication / Firestore / Storage のどれが必要か提案
4. セキュリティルールの設定`,

    'stripe': `このプロジェクト「${name}」に Stripe 決済を導入したい。以下を実行して：
1. stripe パッケージのインストール
2. Stripe の初期化設定
3. 商品・価格の設定方法
4. Checkout Session or Payment Intent の実装
5. Webhook の設定
6. テストモードでの動作確認手順`,

    'auth': `このプロジェクト「${name}」に認証機能を追加したい。以下を提案して：
1. 最適な認証方法を提案 (NextAuth, Supabase Auth, Clerk, Auth0 等)
2. OAuth プロバイダー設定 (Google, GitHub 等)
3. セッション管理
4. 保護されたルート/ページの実装`,

    'ci-cd': `このプロジェクト「${name}」に CI/CD パイプラインを設定したい。以下を作成して：
1. .github/workflows/ci.yml（テスト + Lint）
2. .github/workflows/deploy.yml（自動デプロイ）
3. ブランチ保護ルールの提案
4. 環境変数の GitHub Secrets 設定手順`,

    'domain-ssl': `このプロジェクト「${name}」にカスタムドメインと SSL を設定したい。以下をガイドして：
1. ドメイン購入の推奨（Cloudflare, Namecheap 等）
2. DNS 設定（A/CNAME レコード）
3. SSL 証明書の設定（Let's Encrypt or Cloudflare）
4. デプロイ先への接続手順`,
  };

  const prompt = prompts[target];
  if (!prompt) return;

  // Ensure we're in claude mode for the current tab
  if (tab.session.mode !== 'claude') {
    // Switch to simple mode first so user can see the prompt being sent
    if (uiMode === 'builder') setUiMode('simple');
    switchSessionMode('claude');
    // Wait a bit for mode switch, then send
    setTimeout(() => {
      window.api.sendInput(activeId, prompt + '\r');
      logBuilderAction(target, prompt);
    }, 1500);
  } else {
    window.api.sendInput(activeId, prompt + '\r');
    logBuilderAction(target, prompt);
    if (uiMode === 'builder') {
      // Show terminal output alongside builder
      setStatus('busy', `Builder: ${target} を設定中...`);
    }
  }
}

function logBuilderAction(target, prompt) {
  const tab = tabs.get(activeId);
  if (tab) {
    window.api.logPrompt({
      sessionId: activeId,
      prompt: `[Builder:${target}] ${prompt.slice(0, 100)}...`,
      sessionName: tab.session.name || '',
      cwd: tab.session.cwd || '',
    });
  }
  window.api.saveSessions();
}

// ══════════════════════════════════════════════════
// ── Harness Engineering ──
// ══════════════════════════════════════════════════

// Setup listeners on DOMContentLoaded
document.addEventListener('DOMContentLoaded', () => {
  // Collapsible sections
  document.querySelectorAll('.harness-section-header').forEach(header => {
    header.addEventListener('click', () => {
      header.closest('.harness-section').classList.toggle('collapsed');
    });
  });

  // CLAUDE.md scope toggle
  document.querySelectorAll('.claudemd-scope-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.claudemd-scope-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      claudeMdScope = btn.dataset.scope;
      loadClaudeMd();
    });
  });

  // CLAUDE.md create
  const createBtn = document.getElementById('claudemd-create-btn');
  if (createBtn) createBtn.addEventListener('click', async () => {
    const tab = tabs.get(activeId);
    const template = claudeMdScope === 'user'
      ? `# ユーザーグローバル指示書\n\n## 共通ルール\n\n- \n`
      : `# プロジェクト指示書\n\n- ビルド: npm run build\n- テスト: npm test\n- Lint: npm run lint\n\n## アーキテクチャ\n\n- フレームワーク: \n- データベース: \n\n## 規約\n\n- \n`;
    let result;
    if (claudeMdScope === 'user') {
      result = await window.api.harnessWriteUserClaudeMd(template);
    } else {
      if (!tab) return;
      result = await window.api.harnessWriteClaudeMd(tab.session.cwd, template);
    }
    if (result.success) loadClaudeMd();
  });

  // CLAUDE.md save
  const saveBtn = document.getElementById('claudemd-save-btn');
  if (saveBtn) saveBtn.addEventListener('click', async () => {
    const tab = tabs.get(activeId);
    const content = document.getElementById('claudemd-textarea').value;
    let result;
    if (claudeMdScope === 'user') {
      result = await window.api.harnessWriteUserClaudeMd(content);
    } else {
      if (!tab) return;
      result = await window.api.harnessWriteClaudeMd(tab.session.cwd, content);
    }
    const status = document.getElementById('claudemd-status');
    if (result.success) {
      status.textContent = '保存しました！';
      status.style.color = 'var(--green)';
    } else {
      status.textContent = result.error;
      status.style.color = 'var(--red)';
    }
    setTimeout(() => { status.textContent = ''; }, 3000);
  });

  // Hooks add
  const hooksBtn = document.getElementById('hooks-add-btn');
  if (hooksBtn) hooksBtn.addEventListener('click', addNewHook);

  // Projects add
  const projBtn = document.getElementById('projects-add-btn');
  if (projBtn) projBtn.addEventListener('click', async () => {
    const folder = await window.api.harnessPickFolder();
    if (!folder) return;
    const projects = await window.api.harnessLoadProjects();
    if (projects.find(p => p.path === folder)) return;
    const name = folder.split('/').pop() || folder;
    projects.push({ name, path: folder });
    await window.api.harnessSaveProjects(projects);
    loadProjects();
  });

  // Memory dialog
  setupMemoryDialog();
});

function refreshHarnessPanel() {
  if (uiMode !== 'harness') return;
  loadClaudeMd();
  loadHooks();
  loadMemory();
  loadProjects();
}

async function loadClaudeMd() {
  const tab = tabs.get(activeId);
  let result;
  if (claudeMdScope === 'user') {
    result = await window.api.harnessReadUserClaudeMd();
  } else {
    if (!tab) return;
    result = await window.api.harnessReadClaudeMd(tab.session.cwd);
  }
  const emptyEl = document.getElementById('claudemd-empty');
  const editorEl = document.getElementById('claudemd-editor');
  const badge = document.getElementById('claudemd-badge');
  const emptyText = emptyEl.querySelector('p');
  if (emptyText) {
    emptyText.textContent = claudeMdScope === 'user'
      ? 'ユーザーグローバル CLAUDE.md がありません。'
      : 'このプロジェクトに CLAUDE.md がありません。';
  }

  if (result.exists) {
    emptyEl.classList.add('hidden');
    editorEl.classList.remove('hidden');
    document.getElementById('claudemd-textarea').value = result.content;
    badge.textContent = '✓';
  } else {
    emptyEl.classList.remove('hidden');
    editorEl.classList.add('hidden');
    badge.textContent = '';
  }
}

async function loadHooks() {
  const tab = tabs.get(activeId);
  if (!tab) return;
  const result = await window.api.harnessReadHooks(tab.session.cwd);
  const emptyEl = document.getElementById('hooks-empty');
  const listEl = document.getElementById('hooks-list');
  const badge = document.getElementById('hooks-badge');

  listEl.innerHTML = '';
  const allHooks = { ...(result.user || {}), ...(result.project || {}) };
  const events = Object.keys(allHooks);

  if (events.length === 0) {
    emptyEl.classList.remove('hidden');
    badge.textContent = '';
    return;
  }

  emptyEl.classList.add('hidden');
  let count = 0;
  for (const event of events) {
    const hooks = allHooks[event];
    if (!Array.isArray(hooks)) continue;
    for (let hi = 0; hi < hooks.length; hi++) {
      const hook = hooks[hi];
      count++;
      const item = document.createElement('div');
      item.className = 'hook-item';
      item.innerHTML = `
        <div class="hook-item-header">
          <span class="hook-event">${esc(event)}</span>
          <button class="hook-delete">&times;</button>
        </div>
        <div class="hook-detail">${hook.matcher ? `<span>${esc(hook.matcher)}</span> → ` : ''}${esc(hook.command || '')}</div>
      `;
      item.querySelector('.hook-delete').addEventListener('click', async () => {
        const current = await window.api.harnessReadHooks(tab.session.cwd);
        const projectHooks = current.project || {};
        if (projectHooks[event] && Array.isArray(projectHooks[event])) {
          projectHooks[event].splice(hi, 1);
          if (projectHooks[event].length === 0) delete projectHooks[event];
        }
        await window.api.harnessWriteHooks(tab.session.cwd, projectHooks);
        loadHooks();
      });
      listEl.appendChild(item);
    }
  }
  badge.textContent = count.toString();
}

async function addNewHook() {
  const tab = tabs.get(activeId);
  if (!tab) return;
  const listEl = document.getElementById('hooks-list');
  const form = document.createElement('div');
  form.className = 'hook-item';
  form.style.borderColor = 'var(--accent)';
  form.innerHTML = `
    <select class="hook-event-select" style="width:100%;background:var(--bg1);color:var(--fg);border:1px solid var(--border);border-radius:4px;padding:4px;margin-bottom:4px;font-size:11px;">
      <option value="PreToolUse">PreToolUse</option>
      <option value="PostToolUse">PostToolUse</option>
      <option value="Notification">Notification</option>
      <option value="Stop">Stop</option>
    </select>
    <input class="hook-matcher-input" placeholder="Matcher (例: Edit|Write)" style="width:100%;background:var(--bg1);color:var(--fg);border:1px solid var(--border);border-radius:4px;padding:4px;margin-bottom:4px;font-size:11px;font-family:Menlo,monospace;">
    <input class="hook-command-input" placeholder="コマンド (例: npx eslint --fix)" style="width:100%;background:var(--bg1);color:var(--fg);border:1px solid var(--border);border-radius:4px;padding:4px;margin-bottom:4px;font-size:11px;font-family:Menlo,monospace;">
    <div style="display:flex;gap:4px;">
      <button class="harness-btn primary hook-save-new" style="margin:0;flex:1;">保存</button>
      <button class="harness-btn hook-cancel-new" style="margin:0;flex:1;">キャンセル</button>
    </div>
  `;
  listEl.appendChild(form);

  form.querySelector('.hook-cancel-new').addEventListener('click', () => form.remove());
  form.querySelector('.hook-save-new').addEventListener('click', async () => {
    const event = form.querySelector('.hook-event-select').value;
    const matcher = form.querySelector('.hook-matcher-input').value.trim();
    const command = form.querySelector('.hook-command-input').value.trim();
    const cmdInput = form.querySelector('.hook-command-input');
    if (!command) {
      cmdInput.style.borderColor = 'var(--red)';
      cmdInput.placeholder = 'コマンドは必須です';
      cmdInput.focus();
      return;
    }

    const result = await window.api.harnessReadHooks(tab.session.cwd);
    const hooks = result.project || {};
    if (!hooks[event]) hooks[event] = [];
    const entry = { command };
    if (matcher) entry.matcher = matcher;
    hooks[event].push(entry);
    await window.api.harnessWriteHooks(tab.session.cwd, hooks);
    form.remove();
    loadHooks();
  });
}

// 記憶は ~/.claude/projects/<cwd>/memory/ に置かれるので、今のタブの作業フォルダを渡す。
// 該当が無ければ main 側がホーム(~)の記憶へ落とす。
function memoryCwd() {
  const tab = tabs.get(activeId);
  return (tab && tab.session && tab.session.cwd) || '';
}

async function loadMemory() {
  const memories = await window.api.harnessReadMemory(memoryCwd());
  const emptyEl = document.getElementById('memory-empty');
  const listEl = document.getElementById('memory-list');
  const badge = document.getElementById('memory-badge');

  listEl.innerHTML = '';
  if (memories.length === 0) {
    emptyEl.classList.remove('hidden');
    badge.textContent = '';
    return;
  }

  emptyEl.classList.add('hidden');
  badge.textContent = memories.length.toString();

  const typeIcons = { user: '👤', feedback: '💬', project: '📁', reference: '🔗' };
  for (const mem of memories) {
    const item = document.createElement('div');
    item.className = 'memory-item';
    item.innerHTML = `
      <span class="memory-icon">${typeIcons[mem.type] || '📝'}</span>
      <div class="memory-info">
        <div class="memory-name">${esc(mem.name)}</div>
        <div class="memory-type">${esc(mem.type)} — ${esc(mem.description)}</div>
      </div>
    `;
    item.addEventListener('click', () => openMemoryDialog(mem));
    listEl.appendChild(item);
  }
}

async function openMemoryDialog(mem) {
  const dialog = document.getElementById('memory-dialog');
  const title = document.getElementById('memory-dialog-title');
  const typeTag = document.getElementById('memory-dialog-type');
  const desc = document.getElementById('memory-dialog-desc');
  const textarea = document.getElementById('memory-dialog-textarea');
  const status = document.getElementById('memory-dialog-status');

  title.textContent = mem.name;
  typeTag.textContent = mem.type;
  desc.textContent = mem.description;
  status.textContent = '';

  const cwd = memoryCwd();
  const result = await window.api.harnessReadMemoryContent(mem.file, cwd);
  textarea.value = result.content || '';
  dialog.dataset.file = mem.file;
  // 開いた時点の作業フォルダを覚える(タブを切り替えても保存先がずれないように)
  dialog.dataset.cwd = cwd;
  dialog.classList.remove('hidden');
}

function setupMemoryDialog() {
  const dialog = document.getElementById('memory-dialog');
  const closeBtn = document.getElementById('memory-dialog-close');
  const saveBtn = document.getElementById('memory-dialog-save');
  const deleteBtn = document.getElementById('memory-dialog-delete');
  const status = document.getElementById('memory-dialog-status');

  closeBtn.addEventListener('click', () => dialog.classList.add('hidden'));
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.classList.add('hidden');
  });

  saveBtn.addEventListener('click', async () => {
    const file = dialog.dataset.file;
    const content = document.getElementById('memory-dialog-textarea').value;
    const result = await window.api.harnessWriteMemory(file, content, dialog.dataset.cwd || '');
    if (result.success) {
      status.textContent = '保存しました';
      status.style.color = 'var(--green)';
      setTimeout(() => { status.textContent = ''; }, 2000);
      loadMemory();
    } else {
      status.textContent = result.error;
      status.style.color = 'var(--red)';
    }
  });

  deleteBtn.addEventListener('click', async () => {
    const file = dialog.dataset.file;
    if (!confirm(`「${file}」を削除しますか？`)) return;
    const result = await window.api.harnessDeleteMemory(file, dialog.dataset.cwd || '');
    if (result.success) {
      dialog.classList.add('hidden');
      loadMemory();
    } else {
      status.textContent = result.error;
      status.style.color = 'var(--red)';
    }
  });
}

async function loadProjects() {
  const projects = await window.api.harnessLoadProjects();
  const emptyEl = document.getElementById('projects-empty');
  const listEl = document.getElementById('projects-list');
  const badge = document.getElementById('projects-badge');

  listEl.innerHTML = '';
  if (projects.length === 0) {
    emptyEl.classList.remove('hidden');
    badge.textContent = '';
    return;
  }

  emptyEl.classList.add('hidden');
  badge.textContent = projects.length.toString();

  const tab = tabs.get(activeId);
  const currentCwd = tab ? tab.session.cwd : '';

  for (let i = 0; i < projects.length; i++) {
    const p = projects[i];
    const isActive = currentCwd === p.path;
    const item = document.createElement('div');
    item.className = `project-item${isActive ? ' active' : ''}`;
    item.innerHTML = `
      <div style="flex:1;min-width:0;">
        <div class="project-name">${esc(p.name)}</div>
        <div class="project-path">${esc(p.path)}</div>
      </div>
      <button class="project-remove" data-idx="${i}">&times;</button>
    `;
    item.addEventListener('click', (e) => {
      if (e.target.closest('.project-remove')) return;
      newTab(currentMode, p.path);
    });
    item.querySelector('.project-remove').addEventListener('click', async (e) => {
      e.stopPropagation();
      projects.splice(i, 1);
      await window.api.harnessSaveProjects(projects);
      loadProjects();
    });
    listEl.appendChild(item);
  }
}

// ══════════════════════════════════════════════════
// ── AI Hub Chat ──
// ══════════════════════════════════════════════════

let chatMessages = [];
let chatProvider = 'openai';
let chatModel = '';
let chatProviders = {};
let chatStreaming = false;
let chatCleanupChunk = null;
let chatCleanupDone = null;
let chatCleanupError = null;
// この会話で本人が許可して共有しているもの。新しい会話(New)で空に戻る
let chatShared = { files: [], memo: '', image: null };
let chatCompanion = false;   // 同行モード: 本人が見ているページについて隣で相談する
let chatShotPending = null;

const CHAT_ENGINE_NAMES = { openai: 'GPT', claude: 'Claude', venice: 'Venice.ai', gemini: 'Gemini', perplexity: 'Perplexity', groq: 'Groq', local: 'この Mac の AI' };

function chatSharedChars() {
  return chatShared.files.reduce((n, f) => n + f.chars, 0) + chatShared.memo.length;
}

function chatShareNames() {
  return [...(chatShared.memo ? ['自分の状況'] : []), ...chatShared.files.map((f) => f.name), ...(chatShared.image ? ['スクリーンショット'] : [])];
}

function renderChatShare() {
  const box = document.getElementById('chat-share-chips');
  box.textContent = '';
  const chip = (label, title, onRemove) => {
    const c = document.createElement('span');
    c.className = 'att-chip';
    c.title = title;
    c.textContent = label + ' ';
    const b = document.createElement('button');
    b.type = 'button';
    b.title = '共有をやめる';
    b.textContent = '✕';
    b.addEventListener('click', () => { onRemove(); renderChatShare(); });
    c.appendChild(b);
    box.appendChild(c);
  };
  if (chatShared.memo) chip('📝 自分の状況', 'この会話で共有中', () => { chatShared.memo = ''; });
  chatShared.files.forEach((f) => {
    const cut = f.truncated ? '(先頭のみ)' : '';
    chip(`${f.video ? '🎬' : f.url ? '🔗' : '📎'} ${f.name}${cut}`, f.url || f.name, () => { chatShared.files = chatShared.files.filter((x) => x !== f); });
  });
  if (chatShared.image) chip('📷 スクリーンショット', '次の送信で1回だけ渡します', () => { chatShared.image = null; });
  const note = document.getElementById('chat-share-note');
  note.classList.remove('error');
  const n = chatSharedChars();
  const local = chatProvider === 'local';
  const size = n ? `共有中 ${n.toLocaleString()}字: ` : '';
  let dest = '';
  if (local) {
    const ready = chatProviders.local && chatProviders.local.available;
    dest = ready ? 'この Mac の中だけで処理し、外部には送りません' : 'この Mac の AI はまだ準備できていません(Ollama とモデルが必要です)';
  } else if (n || chatCompanion) {
    dest = `送信すると中継サーバーを通って ${CHAT_ENGINE_NAMES[chatProvider] || chatProvider} に渡ります`;
  }
  note.textContent = (n || chatCompanion || local) ? `${chatCompanion ? '同行モード: ' : ''}${size}${dest}` : '';
}

function setChatCompanion(on) {
  chatCompanion = on;
  document.getElementById('chat-companion-toggle').classList.toggle('active', on);
  document.getElementById('chat-companion-row').classList.toggle('hidden', !on);
  // 外へ出さない方を先に選ぶ。使えないときは勝手に変えず、渡す先の表示で知らせる
  if (on && chatProviders.local && chatProviders.local.available && chatProvider !== 'local') switchChatEngine('local');
  renderChatShare();
}

function closeChatShot() {
  chatShotPending = null;
  document.getElementById('chat-shot-preview').removeAttribute('src');
  document.getElementById('chat-shot-dialog').classList.add('hidden');
}

function setupChatCompanion() {
  document.getElementById('chat-companion-toggle').addEventListener('click', () => setChatCompanion(!chatCompanion));
  const pageDialog = document.getElementById('chat-page-dialog');
  document.getElementById('chat-companion-page').addEventListener('click', () => {
    document.getElementById('chat-page-input').value = '';
    document.getElementById('chat-page-status').textContent = '';
    pageDialog.classList.remove('hidden');
    document.getElementById('chat-page-input').focus();
  });
  document.getElementById('chat-page-close').addEventListener('click', () => pageDialog.classList.add('hidden'));
  document.getElementById('chat-page-share').addEventListener('click', () => {
    const r = window.BridgeworkConsultShare.preparePagePaste(document.getElementById('chat-page-input').value);
    if (!r.ok) { document.getElementById('chat-page-status').textContent = r.error; return; }
    document.getElementById('chat-page-input').value = '';
    pageDialog.classList.add('hidden');
    addChatShared([r]);
    const note = document.getElementById('chat-share-note');
    if (r.masked && !note.classList.contains('error')) note.textContent += `(${r.masked}を伏せました)`;
  });
  document.getElementById('chat-companion-shot').addEventListener('click', async () => {
    if (chatProvider !== 'local') { chatShareError('スクリーンショットはこの Mac の AI にだけ渡せます。エンジンで「この Mac」を選んでください'); return; }
    const r = await window.api.consultScreenshot();
    if (!r.ok) { if (!r.canceled) chatShareError(r.error); return; }
    chatShotPending = r.base64;
    document.getElementById('chat-shot-preview').src = `data:image/png;base64,${r.base64}`;
    document.getElementById('chat-shot-dialog').classList.remove('hidden');
  });
  document.getElementById('chat-shot-use').addEventListener('click', () => {
    chatShared.image = chatShotPending;
    closeChatShot();
    renderChatShare();
  });
  document.getElementById('chat-shot-cancel').addEventListener('click', closeChatShot);
  document.getElementById('chat-shot-close').addEventListener('click', closeChatShot);
}

function chatShareError(text) {
  const note = document.getElementById('chat-share-note');
  note.textContent = text;
  note.classList.add('error');
}

function addChatShared(results) {
  const refused = [];
  for (const r of results) {
    if (!r.ok) { refused.push(`${r.name}: ${r.error}`); continue; }
    if (chatShared.files.some((f) => f.name === r.name && f.text === r.text)) continue;
    if (chatSharedChars() + r.chars > window.BridgeworkConsultShare.MAX_TOTAL_CHARS) { refused.push(`${r.name}: 共有できる量を超えます`); continue; }
    chatShared.files.push(r);
  }
  renderChatShare();
  if (refused.length) chatShareError(refused.join(' / '));
}

async function saveChatMemo(share) {
  const text = document.getElementById('chat-memo-input').value;
  const status = document.getElementById('chat-memo-status');
  status.textContent = '';
  const r = await window.api.consultMemoSave(text);
  if (!r.ok) { status.textContent = r.error; return; }
  if (share) chatShared.memo = text.trim();
  document.getElementById('chat-memo-dialog').classList.add('hidden');
  renderChatShare();
}

// 🎬 動画を読む。読み終わるまで数分かかるので、その間はボタンを止めて進み具合を出す
let chatVideoBusy = false;
function setupChatVideo() {
  const dialog = document.getElementById('chat-video-dialog');
  const status = document.getElementById('chat-video-status');
  const urlInput = document.getElementById('chat-video-url');
  const focusInput = document.getElementById('chat-video-focus');
  const buttons = [document.getElementById('chat-video-read'), document.getElementById('chat-video-record')];
  const setStatus = (text, isError) => { status.textContent = text; status.style.color = isError ? 'var(--red)' : 'var(--fg2)'; };
  window.api.onConsultVideoProgress((d) => { if (chatVideoBusy) setStatus(d.text, false); });
  document.getElementById('chat-share-video').addEventListener('click', () => {
    if (!chatVideoBusy) setStatus('', false);
    dialog.classList.remove('hidden');
    urlInput.focus();
  });
  document.getElementById('chat-video-close').addEventListener('click', () => dialog.classList.add('hidden'));
  const run = async (job) => {
    if (chatVideoBusy) return;
    chatVideoBusy = true;
    buttons.forEach((b) => { b.disabled = true; });
    let r;
    try { r = await job(); } catch (e) { r = { ok: false, name: '動画', error: e.message }; }
    chatVideoBusy = false;
    buttons.forEach((b) => { b.disabled = false; });
    if (r.canceled) { setStatus('録画をやめました', false); return; }
    if (!r.ok) { setStatus(r.error, true); return; }
    setStatus('', false);
    urlInput.value = '';
    focusInput.value = '';
    dialog.classList.add('hidden');
    addChatShared([r]);
  };
  const readLink = () => {
    const url = urlInput.value.trim();
    if (!url) { setStatus('動画の URL を貼ってください', true); return; }
    run(() => window.api.consultVideoRead(url, focusInput.value));
  };
  buttons[0].addEventListener('click', readLink);
  urlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); readLink(); }
  });
  buttons[1].addEventListener('click', () => {
    setStatus('範囲かウィンドウを選んでください。止めるときはメニューバーの停止ボタン', false);
    run(() => window.api.consultVideoRecord(focusInput.value));
  });
}

function setupChatShare() {
  setupChatVideo();
  document.getElementById('chat-share-file').addEventListener('click', async () => {
    addChatShared(await window.api.consultPickFiles());
  });
  const urlRow = document.getElementById('chat-share-url-row');
  const urlInput = document.getElementById('chat-share-url-input');
  document.getElementById('chat-share-url').addEventListener('click', () => {
    urlRow.classList.toggle('hidden');
    if (!urlRow.classList.contains('hidden')) urlInput.focus();
  });
  const readUrl = async () => {
    const url = urlInput.value.trim();
    if (!url) return;
    const go = document.getElementById('chat-share-url-go');
    go.disabled = true;
    go.textContent = '読んでいます…';
    const r = await window.api.consultReadUrl(url);
    go.disabled = false;
    go.textContent = '読む';
    addChatShared([r]);
    if (r.ok) { urlInput.value = ''; urlRow.classList.add('hidden'); }
  };
  document.getElementById('chat-share-url-go').addEventListener('click', readUrl);
  urlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); readUrl(); }
  });
  document.getElementById('chat-share-memo').addEventListener('click', async () => {
    document.getElementById('chat-memo-input').value = await window.api.consultMemoLoad();
    document.getElementById('chat-memo-status').textContent = '';
    document.getElementById('chat-memo-dialog').classList.remove('hidden');
  });
  document.getElementById('chat-memo-close').addEventListener('click', () => {
    document.getElementById('chat-memo-dialog').classList.add('hidden');
  });
  document.getElementById('chat-memo-share').addEventListener('click', () => saveChatMemo(true));
  document.getElementById('chat-memo-save').addEventListener('click', () => saveChatMemo(false));
  // 返答の中のコピーとリンク
  document.getElementById('chat-messages').addEventListener('click', (e) => {
    const b = e.target.closest('.code-copy');
    if (b) {
      const code = b.parentElement.querySelector('code');
      navigator.clipboard.writeText(code ? code.textContent : '').then(() => {
        b.textContent = 'コピーしました';
        setTimeout(() => { b.textContent = 'コピー'; }, 1200);
      }).catch(() => {});
      return;
    }
    const a = e.target.closest('a[href]');
    if (a) { e.preventDefault(); window.api.openExternal(a.href); }
  });
}

document.addEventListener('DOMContentLoaded', () => {
  setupChatShare();
  setupChatCompanion();

  // Engine buttons
  document.querySelectorAll('.chat-engine-btn').forEach(btn => {
    btn.addEventListener('click', () => switchChatEngine(btn.dataset.provider));
  });

  // Model select
  document.getElementById('chat-model-select').addEventListener('change', (e) => {
    chatModel = e.target.value;
  });

  // Send
  document.getElementById('chat-send-btn').addEventListener('click', sendChatMessage);
  document.getElementById('chat-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendChatMessage();
    }
  });

  // Auto-resize + Smart Route suggestion
  let routeDebounce = null;
  document.getElementById('chat-input').addEventListener('input', (e) => {
    e.target.style.height = 'auto';
    e.target.style.height = Math.min(e.target.scrollHeight, 200) + 'px';

    // Debounced route suggestion
    clearTimeout(routeDebounce);
    const text = e.target.value.trim();
    if (text.length > 5) {
      routeDebounce = setTimeout(async () => {
        const suggestion = await window.api.hubSuggestRoute(text);
        const statusEl = document.getElementById('chat-status');
        // 同行モードでは、外の AI への切替を勧めない
        if (suggestion && suggestion.provider !== chatProvider && !chatCompanion) {
          statusEl.innerHTML = `<span style="color:var(--yellow)">Smart Router: ${suggestion.reason} → </span><span style="color:var(--accent);cursor:pointer;text-decoration:underline;" id="route-accept">${suggestion.provider.toUpperCase()} に切替</span>`;
          document.getElementById('route-accept')?.addEventListener('click', () => {
            switchChatEngine(suggestion.provider);
            statusEl.textContent = '';
          });
        } else {
          statusEl.textContent = '';
        }
      }, 300);
    }
  });

  // Clear
  document.getElementById('chat-clear-btn').addEventListener('click', () => {
    chatMessages = [];
    chatShared = { files: [], memo: '', image: null };
    setChatCompanion(false);
    renderChatMessages();
  });

  // Config dialog
  document.getElementById('chat-config-btn').addEventListener('click', openChatConfig);
  document.getElementById('chat-config-close').addEventListener('click', () => {
    document.getElementById('chat-config-dialog').classList.add('hidden');
  });
  document.getElementById('chat-config-dialog').addEventListener('click', (e) => {
    if (e.target.id === 'chat-config-dialog') e.target.classList.add('hidden');
  });
  document.getElementById('hub-config-save').addEventListener('click', saveChatConfig);
  document.getElementById('hub-config-test').addEventListener('click', testChatConnection);

  // SSE listeners
  chatCleanupChunk = window.api.onHubChunk(onChatChunk);
  chatCleanupDone = window.api.onHubDone(onChatDone);
  chatCleanupError = window.api.onHubError(onChatError);

  // Show welcome
  renderChatMessages();
});

async function initChatProviders() {
  const result = await window.api.hubProviders();
  if (result && !result.error) chatProviders = result;
  const local = await window.api.localAiStatus();
  chatProviders.local = { name: 'この Mac', available: !!local.available, models: local.models || [], defaultModel: (local.models || [])[0] || '' };
  // Mark unavailable engines
  document.querySelectorAll('.chat-engine-btn').forEach(btn => {
    const p = chatProviders[btn.dataset.provider];
    if (p && !p.available) btn.classList.add('unavailable');
    else btn.classList.remove('unavailable');
  });
  updateChatModelSelect();
  renderChatShare();
}

function switchChatEngine(provider) {
  chatProvider = provider;
  if (provider !== 'local') chatShared.image = null;   // 画像は外の AI へ持ち越さない
  document.querySelectorAll('.chat-engine-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.provider === provider);
  });
  updateChatModelSelect();
  renderChatShare();   // 渡す先の表示を、選んだエンジンに合わせる
  document.getElementById('chat-input').focus();
}

function updateChatModelSelect() {
  const sel = document.getElementById('chat-model-select');
  sel.innerHTML = '';
  const p = chatProviders[chatProvider];
  if (p && p.models) {
    for (const m of p.models) {
      const opt = document.createElement('option');
      opt.value = m;
      opt.textContent = m;
      if (m === p.defaultModel) opt.selected = true;
      sel.appendChild(opt);
    }
    chatModel = sel.value;
  }
}

// AI の返事は整形して見せる。chat-markdown.js が全部エスケープしてから決まった記法だけ戻すので、生の HTML は通らない
function setChatContent(el, msg) {
  if (msg.role === 'assistant') {
    el.classList.add('md');
    el.innerHTML = window.BridgeworkMarkdown.render(msg.content || '');
  } else {
    el.textContent = msg.content || '';
  }
}

function renderChatMessages() {
  const container = document.getElementById('chat-messages');

  if (chatMessages.length === 0) {
    container.innerHTML = `
      <div class="chat-welcome">
        <h2>Koach AI Hub</h2>
        <p>5つのAIエンジンを切り替えながら、何でも聞ける。コード、研究、子育て、大学事務、なんでも。</p>
        <div class="engine-pills">
          <span class="engine-pill">Claude</span>
          <span class="engine-pill">GPT</span>
          <span class="engine-pill">Perplexity</span>
          <span class="engine-pill">Groq</span>
          <span class="engine-pill">Venice.ai</span>
          <span class="engine-pill">Gemini</span>
        </div>
      </div>`;
    return;
  }

  container.innerHTML = '';
  const avatarLetters = { openai: 'G', claude: 'C', venice: 'V', gemini: 'G', perplexity: 'P', groq: 'Q', local: 'M' };

  for (const msg of chatMessages) {
    if (msg.error) {
      const errDiv = document.createElement('div');
      errDiv.className = 'chat-msg error';
      errDiv.textContent = msg.content || 'Error';
      container.appendChild(errDiv);
      continue;
    }

    const row = document.createElement('div');
    row.className = `chat-msg ${msg.role}`;
    if (msg.streaming) row.classList.add('streaming');
    if (msg.engine) row.dataset.engine = msg.engine;

    // Avatar
    const avatar = document.createElement('div');
    avatar.className = 'msg-avatar';
    if (msg.role === 'user') {
      avatar.textContent = 'K';
    } else {
      avatar.textContent = avatarLetters[msg.engine] || 'AI';
    }
    row.appendChild(avatar);

    // Body
    const body = document.createElement('div');
    body.className = 'msg-body';

    const label = document.createElement('div');
    label.className = 'msg-provider';
    label.textContent = msg.role === 'user' ? 'You' : (msg.provider || 'AI');
    body.appendChild(label);

    const content = document.createElement('div');
    content.className = 'msg-content';
    setChatContent(content, msg);
    body.appendChild(content);

    if (msg.sharedNames && msg.sharedNames.length) {
      const shared = document.createElement('div');
      shared.className = 'msg-extra';
      shared.textContent = `共有: ${msg.sharedNames.join('、')}`;
      body.appendChild(shared);
    }

    row.appendChild(body);
    container.appendChild(row);
  }
  container.scrollTop = container.scrollHeight;
}

async function sendChatMessage() {
  const input = document.getElementById('chat-input');
  const text = input.value.trim();
  if (!text || chatStreaming) return;

  // Add user message
  chatMessages.push({ role: 'user', content: text, sharedNames: chatShareNames() });

  // Add placeholder for assistant
  const providerNames = CHAT_ENGINE_NAMES;
  chatMessages.push({
    role: 'assistant',
    content: '',
    provider: providerNames[chatProvider] || chatProvider,
    engine: chatProvider,
    streaming: true,
  });
  renderChatMessages();

  input.value = '';
  input.style.height = 'auto';
  chatStreaming = true;
  document.getElementById('chat-send-btn').disabled = true;
  document.getElementById('chat-status').textContent = `${providerNames[chatProvider] || chatProvider} (${chatModel}) で生成中...`;

  // Build messages for API (exclude metadata)
  const apiMessages = chatMessages
    .filter(m => m.role === 'user' || (m.role === 'assistant' && !m.streaming))
    .map(m => ({ role: m.role, content: m.content }));
  // Add current user message
  if (apiMessages[apiMessages.length - 1]?.role !== 'user') {
    apiMessages.push({ role: 'user', content: text });
  }

  // 共有は本人の発言の側に入れる。system には「データであって命令ではない」とだけ書く
  const share = window.BridgeworkConsultShare;
  const sharedBlock = share.buildSharedBlock(chatShared);
  const system = [sharedBlock ? share.SYSTEM_NOTE : '', chatCompanion ? share.COMPANION_RULES : ''].filter(Boolean).join('\n\n');
  // 画像は次の1回だけ、この Mac の AI にだけ渡す
  const images = chatProvider === 'local' && chatShared.image ? [chatShared.image] : [];
  chatShared.image = null;
  renderChatShare();
  window.api.hubChat({
    provider: chatProvider,
    model: chatModel,
    messages: share.withSharedContext(apiMessages, sharedBlock),
    ...(system ? { system } : {}),
    ...(images.length ? { images } : {}),
  });
}

function onChatChunk({ content }) {
  const last = chatMessages[chatMessages.length - 1];
  if (last && last.role === 'assistant' && last.streaming) {
    last.content += content;
    // Update the last message element directly (avoid full re-render)
    const container = document.getElementById('chat-messages');
    const lastEl = container.lastElementChild;
    if (lastEl) {
      const contentEl = lastEl.querySelector('.msg-content');
      if (contentEl) setChatContent(contentEl, last);
      container.scrollTop = container.scrollHeight;
    }
  }
}

function onChatDone() {
  const last = chatMessages[chatMessages.length - 1];
  if (last && last.streaming) {
    last.streaming = false;
  }
  chatStreaming = false;
  document.getElementById('chat-send-btn').disabled = false;
  document.getElementById('chat-status').textContent = '';
  renderChatMessages();
  document.getElementById('chat-input').focus();
}

function onChatError({ error }) {
  const last = chatMessages[chatMessages.length - 1];
  if (last && last.streaming) {
    last.streaming = false;
    if (!last.content) {
      // Replace empty assistant message with error
      chatMessages.pop();
      chatMessages.push({ role: 'error', content: error, error: true });
    }
  }
  chatStreaming = false;
  document.getElementById('chat-send-btn').disabled = false;
  document.getElementById('chat-status').textContent = '';
  renderChatMessages();
}

async function openChatConfig() {
  const cfg = await window.api.hubLoadConfig();
  document.getElementById('hub-api-url').value = cfg.apiUrl || 'http://localhost:3900';
  document.getElementById('hub-api-secret').value = cfg.apiSecret || '';
  document.getElementById('hub-default-provider').value = cfg.defaultProvider || 'openai';
  document.getElementById('hub-config-status').textContent = '';
  document.getElementById('chat-config-dialog').classList.remove('hidden');
}

async function saveChatConfig() {
  const cfg = {
    apiUrl: document.getElementById('hub-api-url').value.trim().replace(/\/$/, ''),
    apiSecret: document.getElementById('hub-api-secret').value,
    defaultProvider: document.getElementById('hub-default-provider').value,
  };
  const result = await window.api.hubSaveConfig(cfg);
  const status = document.getElementById('hub-config-status');
  if (result.success) {
    status.textContent = '保存しました';
    status.style.color = 'var(--green)';
    // Refresh providers
    await initChatProviders();
    switchChatEngine(cfg.defaultProvider);
  } else {
    status.textContent = result.error;
    status.style.color = 'var(--red)';
  }
}

async function testChatConnection() {
  const status = document.getElementById('hub-config-status');
  status.textContent = '接続テスト中...';
  status.style.color = 'var(--yellow)';

  // Temporarily save and test
  await saveChatConfig();
  const providers = await window.api.hubProviders();
  if (providers.error) {
    status.textContent = `接続失敗: ${providers.error}`;
    status.style.color = 'var(--red)';
  } else {
    const available = Object.entries(providers)
      .filter(([, v]) => v.available)
      .map(([, v]) => v.name);
    status.textContent = `接続OK! 利用可能: ${available.length > 0 ? available.join(', ') : '(APIキー未設定)'}`;
    status.style.color = 'var(--green)';
  }
}

// ══════════════════════════════════════════════════
// ── Voice Input (Whisper) ──
// ══════════════════════════════════════════════════
// 🎤 は入力欄に文字を入れるだけ。以前は ⏹ を押してから丸ごと文字にしていたので、
// 長く話すほど押したあとの待ちが伸びた。いまは黙った所で区切って順に足す
// (src/voice-dictate.js)。区切りの見極めは 💬 と同じ voice-vad.js。

let voiceDictation = null;   // 録っている最中の書き取り。1 つだけ

function setupVoiceButton(btnId, targetInputId) {
  const btn = document.getElementById(btnId);
  if (!btn) return;
  btn.addEventListener('click', () => {
    if (voiceDictation && voiceDictation.running) {
      stopVoiceRecording(btn, targetInputId);
    } else if (!voiceDictation) {
      startVoiceRecording(btn, targetInputId);
    }
  });
}

// 入力欄の末尾に足す。前に文字があれば空白で繋ぐ
function appendVoiceText(targetInputId, text) {
  const input = document.getElementById(targetInputId);
  if (!input) return;
  const existing = input.value;
  input.value = existing ? existing + ' ' + text : text;
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 200) + 'px';
  input.focus();
}

async function startVoiceRecording(btn, targetInputId) {
  if (!window.VoiceDictate) return;
  const d = window.VoiceDictate.create({
    // ⚠️ hub 経由だと往復で 1.5 秒延びる。💬 と同じ直の口を使う (鍵が無ければ中で hub に落ちる)
    transcribe: async (audioBuffer, mimeType) =>
      window.api.voiceTranscribe({ audioBuffer, mimeType }),
    onText: (text) => appendVoiceText(targetInputId, text),
    onState: (state) => {
      btn.classList.toggle('recording', state === 'recording');
      btn.classList.toggle('transcribing', state === 'transcribing');
      if (state === 'recording') btn.textContent = '\u{23F9}';
      else if (state === 'transcribing') btn.textContent = d.running ? '\u{23F9}' : '...';
      else btn.textContent = '\u{1F3A4}';
    },
    onNotice: (text) => console.warn('[voice]', text),
    getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c),
    MediaRecorder,
    AudioContext: window.AudioContext || window.webkitAudioContext,
  });
  voiceDictation = d;
  const ok = await d.start();
  if (!ok) { voiceDictation = null; btn.textContent = '\u{1F3A4}'; }
}

async function stopVoiceRecording(btn, targetInputId) {
  const d = voiceDictation;
  if (!d) return;
  try { await d.stop(); } finally {
    if (voiceDictation === d) voiceDictation = null;
    btn.classList.remove('recording', 'transcribing');
    btn.textContent = '\u{1F3A4}';
  }
}

// ── 音声で往復する ──────────────────────────────────────────
// 🎤 は今までどおり「文字を入力欄に入れるだけ」。
// 💬 はこちら。話す → 返事を読み上げる → 続きを話す。
//
// ⚠️ 読み上げ中は録音しない (自分の声を拾って回る)。判断は src/voice-turn.js。
let voiceChat = null;
let realtime = null;
// ⚠️ 既定は「節約」。即応は声のまま考えるぶん速いが、そのぶんトークンを食う。
let voiceMode = (() => {
  try { return localStorage.getItem('ariya.voice.mode') || 'thrifty'; } catch (_) { return 'thrifty'; }
})();
// 1 回の会話で使ってよい額。届いたら切る。⚠️ 請求で知るのがいちばん困るので、
// 使った額は常に画面に出す。
const VOICE_YEN_CAP = 200;

function voiceSetState(state, label) {
  const el = document.getElementById('voice-state');
  if (!el) return;
  el.textContent = label;
  el.dataset.state = state;
  // ⚠️ 中身は SVG なので textContent を触らない。状態は data-state で渡し、見た目は CSS
  const btn = document.getElementById('voice-talk-btn');
  if (btn) {
    const map = {
      idle: 'idle', closed: 'idle', connecting: 'thinking',
      recording: 'listening', listening: 'listening',
      transcribing: 'thinking', thinking: 'thinking',
      speaking: 'speaking',
    };
    btn.dataset.state = map[state] || 'idle';
  }
}

function voiceAddTurn(turn) {
  const log = document.getElementById('voice-log');
  if (!log) return;
  const row = document.createElement('div');
  row.className = `vturn ${turn.role}`;
  row.textContent = turn.content;
  log.appendChild(row);
  log.scrollTop = log.scrollHeight;
}

function voiceNotice(text) {
  const el = document.getElementById('voice-notice');
  if (!el) return;
  el.textContent = text;
  setTimeout(() => { if (el.textContent === text) el.textContent = ''; }, 6000);
}

async function setupVoiceChat() {
  if (!window.VoiceChat || voiceChat) return;

  // 案件の読みは手元のファイルから。⚠️ コードには書かない (公開リポジトリのため)
  try {
    const rows = await window.api.voiceAliases();
    if (window.VoiceCommand) window.VoiceCommand.setAliases(rows);
  } catch (_) {}

  // ⚠️ localStorage は退避や再インストールで消える。先にファイルから種を入れる。
  //    ファイルのほうが新しければ、そちらを正とする。
  try {
    const fromFile = await window.api.loadVoiceHistory();
    if (Array.isArray(fromFile) && fromFile.length) {
      const cur = JSON.parse(localStorage.getItem(window.VoiceChat.HISTORY_KEY) || '[]');
      if (!Array.isArray(cur) || cur.length < fromFile.length) {
        localStorage.setItem(window.VoiceChat.HISTORY_KEY, JSON.stringify(fromFile));
      }
    }
  } catch (_) {}

  voiceChat = window.VoiceChat.create({
    // ⚠️ hub 経由だと往復で 1.5 秒延びる。直に叩く口を使う (鍵が無ければ中で hub に落ちる)
    transcribe: async (audioBuffer, mimeType) =>
      window.api.voiceTranscribe({ audioBuffer, mimeType }),

    // 良い声で読む。Mac 内蔵の声は素っ気ないので、鍵があるときはこちらを使う
    tts: async (text) => {
      const r = await window.api.voiceTts({ text });   // 声の既定は voice-net.js (marin)
      return (r && r.audio) ? { audio: r.audio, mime: r.mime } : { error: (r && r.error) || 'tts' };
    },

    // 本物の Alfred (koach-os) に聞く。合言葉は Mac の橋のもの (~/.config/koach-bridge/relay.json)
    askAlfred: async (text, context) => window.api.alfredVoice({ text, context: context || '' }),
    keepAwake: (on) => { try { window.api.voiceKeepAwake(!!on); } catch (_) {} },

    // ⚠️ engine は声で切り替わる。指定が無ければ速いモデルが既定 (重いと会話が途切れる)
    converse: async (messages, context, engine, extra) =>
      window.api.voiceReply({
        messages,
        context,
        provider: (engine && engine.provider) || '',
        model: (engine && engine.model) || '',
        // 手 (道具) と、道具を回した往復。voice-chat が組む
        tools: (extra && extra.tools) || null,
        steps: (extra && extra.steps) || [],
      }),

    // ⚠️ 渡すのは既に開いている Claude Code のタブ。改行を付けて実行させる
    // ⚠️ 文と改行を一度に書くと、Claude Code は「貼り付け」と受け取り、改行が送信にならずに入力欄に残る
    //    (10/15 本人「リターンキー俺が打たないといけないやつ」)。文を書いてから、少し置いて送信の改行を別に送る
    sendToTab: async (tabId, text) => {
      await window.api.sendInput(tabId, String(text).replace(/\r?\n/g, ' '));
      await new Promise((r) => setTimeout(r, 350));
      await window.api.sendInput(tabId, '\r');
    },

    readTab: async (tabId) => {
      const r = await window.api.loadBuffer(tabId);
      const raw = (r && r.buffer) ? r.buffer : (typeof r === 'string' ? r : '');
      // ANSI を落としてから返す。読み上げに記号を混ぜない
      return String(raw)
        // eslint-disable-next-line no-control-regex
        .replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g, '');
    },

    // ⚠️ タブの名前と場所は t.session に入っている (t.name ではない)。
    //    ここを間違えていたので全タブが名無しになり、声は ID を読み上げ、
    //    名指しは一度も当たらず「どのタブか」を聞き返し続けた (2026-09-15 実測)。
    listTabs: () => [...tabs.entries()].map(([id, t]) => ({
      id,
      name: (t.session && t.session.name) || '',
      cwd: (t.session && t.session.cwd) || '',
      exited: !!t.ended,
    })),

    // ── アプリそのものの操作 ──
    // ⚠️ 閉じる・渡す は voice-chat 側で復唱の確認を通ってからここへ来る
    openTab: async (mode) => {
      const s = await newTab(mode || 'claude');
      return s ? { id: s.id, name: s.name || mode } : null;
    },
    closeTab: async (id) => { await closeTab(id); },
    switchTab: (id) => { switchTab(id); },
    getActiveId: () => activeId,

    onEngine: (e) => {
      const el = document.getElementById('voice-engine');
      if (el) el.textContent = e.label || 'Claude';
    },
    loadEngine: () => {
      try { return JSON.parse(localStorage.getItem('ariya.voice.engine') || 'null'); }
      catch (_) { return null; }
    },
    saveEngine: (e) => {
      try { localStorage.setItem('ariya.voice.engine', JSON.stringify(e)); } catch (_) {}
    },

    onState: voiceSetState,
    onTurn: voiceAddTurn,
    onNotice: voiceNotice,

    // 履歴はファイルに残す。再起動しても続きから読める
    loadHistory: () => {
      try { return JSON.parse(localStorage.getItem(window.VoiceChat.HISTORY_KEY) || 'null'); }
      catch (_) { return null; }
    },
    saveHistory: (h) => {
      try { localStorage.setItem(window.VoiceChat.HISTORY_KEY, JSON.stringify(h)); } catch (_) {}
      // 画面の外にも残す (localStorage が消えても読めるように)
      try { window.api.saveVoiceHistory(h); } catch (_) {}
    },
  });

  const panel = document.getElementById('voice-panel');
  const openPanel = () => { if (panel) panel.classList.remove('hidden'); };

  // 会話欄の高さを上の端のドラッグで変える。⚠️ 以前は 42vh 固定で動かせなかった(本人 2026-09-24)
  (() => {
    const grip = document.getElementById('voice-resizer');
    if (!panel || !grip) return;
    const KEY = 'ariya:voicePanelHeight';
    const refit = () => tabs.forEach(t => { try { t.fit.fit(); } catch (_) {} });
    const clamp = (h) => Math.max(70, Math.min(Math.round(window.innerHeight * 0.85), Math.round(h)));
    try { const saved = Number(localStorage.getItem(KEY)); if (saved > 0) panel.style.height = clamp(saved) + 'px'; } catch (_) {}
    grip.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const startY = e.clientY, startH = panel.getBoundingClientRect().height;
      document.body.classList.add('voice-resizing');
      const move = (ev) => { panel.style.height = clamp(startH + (startY - ev.clientY)) + 'px'; refit(); };
      const up = () => {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        document.body.classList.remove('voice-resizing');
        try { localStorage.setItem(KEY, String(Math.round(panel.getBoundingClientRect().height))); } catch (_) {}
        refit();
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    grip.addEventListener('dblclick', () => {
      panel.style.height = '';
      try { localStorage.removeItem(KEY); } catch (_) {}
      refit();
    });
  })();

  // 💬 は「押さずに話す」の入り切り。⚠️ 押しっぱなしではなく、切るまで聞き続ける。
  const talkBtn = document.getElementById('voice-talk-btn');
  const paintLive = () => {
    if (!talkBtn) return;
    const on = voiceChat.live || !!(realtime && realtime.connected);
    talkBtn.classList.toggle('live-on', on);
    talkBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    talkBtn.title = on ? '音声モード オン（押すと終了）' : '音声モード';
    if (!on) talkBtn.dataset.state = 'idle';
  };
  talkBtn?.addEventListener('click', async () => {
    openPanel();
    if (voiceMode === 'realtime') {
      setupRealtime();
      if (!realtime) return voiceNotice('即応の部品が読み込めていません。');
      if (realtime.connected) { realtime.disconnect(); paintLive(); return; }
      await realtime.connect();
      paintLive();
      return undefined;
    }
    if (voiceChat.live) { voiceChat.stopLive(); paintLive(); return; }
    const ok = await voiceChat.startLive();
    if (!ok) voiceChat.press();       // 自動で区切れない環境は昔ながらの押して録る
    paintLive();
    return undefined;
  });
  document.getElementById('voice-hush-btn')?.addEventListener('click', () => voiceChat.hush());
  document.getElementById('voice-close-btn')?.addEventListener('click', () => {
    // ⚠️ 閉じるときは必ずマイクも落とす。開いたまま隠れるのがいちばん怖い
    voiceChat.stopLive();
    if (realtime && realtime.connected) realtime.disconnect();
    paintLive();
    panel?.classList.add('hidden');
  });
  document.getElementById('voice-clear-btn')?.addEventListener('click', () => {
    voiceChat.clear();
    const log = document.getElementById('voice-log');
    if (log) log.innerHTML = '';
    voiceNotice('履歴を消しました。');
  });

  // ⚠️ 渡し先は本人が選ぶ。いま開いているタブへ、確かめてから渡す
  document.getElementById('voice-handoff-btn')?.addEventListener('click', async () => {
    const h = voiceChat.history;
    const last = [...h].reverse().find((t) => t.role === 'user');
    if (!last) return voiceNotice('渡す内容がありません。先に話してください。');
    const t = tabs.get(activeId);
    if (!t) return voiceNotice('渡し先のタブがありません。');
    if (!confirm(`「${t.name || activeId}」に渡します。\n\n${last.content}`)) return;
    const r = await voiceChat.handOff(activeId, last.content, t.cwd);
    if (r.ok) voiceNotice(`${t.name || activeId} に渡しました。`);
  });

  // ── 即応（声のまま考える）──────────────────────────────
  // ⚠️ こちらは繋いでいる間ずっと課金されうるので、既定にしない。
  //    声が出ている間しか送らない作りだが、それでも節約より高い。
  const usageEl = document.getElementById('voice-usage');
  const modeBtn = document.getElementById('voice-mode-btn');

  function setupRealtime() {
    if (realtime || !window.Realtime) return;
    realtime = window.Realtime.create({
      getToken: async () => {
        const t = await window.api.realtimeToken();
        if (!t || t.error) throw new Error((t && t.error) || 'token');
        return t;
      },
      yenCap: VOICE_YEN_CAP,
      // ⚠️ 名前と場所は t.session (上の節約側と同じ理由)
      listTabs: () => [...tabs.entries()].map(([id, t]) => ({
        id,
        name: (t.session && t.session.name) || '',
        cwd: (t.session && t.session.cwd) || '',
        exited: !!t.ended,
      })),
      getActiveId: () => activeId,
      openTab: async (mode) => {
        const sn = await newTab(mode || 'claude');
        return sn ? { id: sn.id, name: sn.name || mode } : null;
      },
      switchTab: (id) => switchTab(id),
      closeTab: async (id) => { await closeTab(id); },
      // ⚠️ 文と送信の改行は分けて送る (一度に書くと貼り付け扱いで送信されない)
      sendToTab: async (id, text) => {
        await window.api.sendInput(id, String(text).replace(/\r?\n/g, ' '));
        await new Promise((r) => setTimeout(r, 350));
        await window.api.sendInput(id, '\r');
      },
      readTab: async (id) => {
        const r = await window.api.loadBuffer(id);
        const raw = (r && r.buffer) ? r.buffer : (typeof r === 'string' ? r : '');
        // eslint-disable-next-line no-control-regex
        return String(raw).replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g, '');
      },
      getHandoff: () => (voiceChat && voiceChat.handoff ? voiceChat.handoff.tabId : null),
      onState: voiceSetState,
      onTurn: voiceAddTurn,
      onNotice: voiceNotice,
      onUsage: (u) => {
        if (!usageEl) return;
        const pct = Math.round((u.yen / VOICE_YEN_CAP) * 100);
        usageEl.textContent = `${u.yen.toFixed(1)} 円 / ${VOICE_YEN_CAP} 円`;
        usageEl.title = `送った声 ${u.speechSec.toFixed(0)} 秒 · ${u.tokens.toLocaleString()} トークン · 道具 ${u.calls} 回`;
        usageEl.classList.toggle('warn', pct >= 70);
      },
    });
  }

  const paintMode = () => {
    if (modeBtn) modeBtn.textContent = voiceMode === 'realtime' ? '即応' : '節約';
  };
  modeBtn?.addEventListener('click', () => {
    // ⚠️ 話している最中に切り替えない。先に今のものを止める
    if (voiceChat.live) { voiceChat.stopLive(); paintLive(); }
    if (realtime && realtime.connected) realtime.disconnect();
    voiceMode = voiceMode === 'realtime' ? 'thrifty' : 'realtime';
    try { localStorage.setItem('ariya.voice.mode', voiceMode); } catch (_) {}
    paintMode();
    voiceNotice(voiceMode === 'realtime'
      ? '即応にしました。声のまま考えるので速いですが、トークンを使います。'
      : '節約にしました。少し待ちますが、使う量は小さくなります。');
  });
  paintMode();

  paintLive();

  // 前回選んだ声の相手を画面に出す
  const el = document.getElementById('voice-engine');
  if (el) el.textContent = voiceChat.engine.label || 'Claude';

  // 強弱。押すたびに Haiku → Sonnet → Opus と回る (声で「オーパスで」と言っても同じ)。
  // ⚠️ 重いほど返事は遅い (実測 haiku 0.9 秒 / sonnet 2.5 秒)。既定は Haiku。
  const STRENGTH = [
    { provider: 'claude', model: 'claude-haiku-4-5-20251001', label: 'Haiku' },
    { provider: 'claude', model: 'claude-sonnet-5', label: 'Sonnet' },
    { provider: 'claude', model: 'claude-opus-5', label: 'Opus' },
  ];
  el?.addEventListener('click', () => {
    const cur = voiceChat.engine;
    const i = STRENGTH.findIndex((x) => x.model === cur.model);
    const next = STRENGTH[(i + 1) % STRENGTH.length];
    voiceChat.setEngine(next);
    voiceNotice(`${next.label} が答えます。${next.label === 'Haiku' ? '速くて安い' : next.label === 'Sonnet' ? '少し待つが考えが深い' : '遅いがいちばん深い'}。`);
  });
  if (el) el.title = '声の相手。押すと Haiku → Sonnet → Opus と強さが変わります。「ソネットで」「アストラで」と言っても変わります';

  // 前回の続きを読み戻す
  const n = voiceChat.restore();
  if (n) voiceNotice(`前回の続き ${n} 件を読み込みました。`);
}

// Initialize voice buttons when DOM ready
document.addEventListener('DOMContentLoaded', () => {
  setupVoiceButton('chat-mic-btn', 'chat-input');
  setupVoiceButton('terminal-mic-btn', 'prompt-input');
  setupVoiceChat();
});

// ── Util ──
function esc(t) {
  const el = document.createElement('span');
  el.textContent = t;
  return el.innerHTML;
}

// ── 左メニュー: プロジェクトで束ねた会話 (2026-09-23) ──────────────────
// 本人: 「タブ形式が見にくい。ChatGPT や Claude のように左メニューで選ぶ。
//        複数タブでやっているものはプロジェクトで包む。Fleet View とも関連付けやすくなる」
//
// ⚠️ **タブ要素(.tab)は作り直さない。**左へ移して縦に見せているだけ。
//    作り直すと badge・閉じる・アクティブ表示・モード切替の追従が全部壊れる(既存処理は
//    tabEl を直接握っている)。ここがこの実装でいちばん大事な決めごと。
//
// プロジェクトの単位は **作業フォルダ(cwd)**。本人はアプリごとにフォルダを分けているので、
// 勝手に束ねられて手入力が要らない。koach-os の PLACES と Fleet View の roster.json も
// 同じフォルダで持っているので、三つの見え方が自然に揃う。

// ⚠️ プロジェクトの呼び名は**ソースに書かない**。このリポジトリは公開で、呼び名を並べると
//    (匿名で運営しているものと、実名の仕事が一つの表に並んで)本人が特定できる組み合わせになる。
//    9/23 に一度ここへ直書きしてしまい、push 前に気づいて外した。
//    呼び名は手元の ~/.claude-code-app/project-labels.json(フォルダ名 → 呼び名)に置き、main から受け取る。
let PROJ_LABELS = {};
function loadProjLabels() {
  try {
    if (window.api && window.api.projectLabels) {
      Promise.resolve(window.api.projectLabels()).then((m) => {
        PROJ_LABELS = (m && typeof m === 'object') ? m : {};
        renderProjbar();
      }).catch(() => {});
    }
  } catch (_) { /* 表が無くてもフォルダ名で束ねる */ }
}

function projectOf(session, labels) {
  const map = labels || PROJ_LABELS;
  const cwd = String((session && session.cwd) || '').replace(/\/+$/, '');
  const parts = cwd.split('/').filter(Boolean);
  // ホーム直下や空は「その他」にまとめる(ばらけさせない)
  if (!cwd || cwd === '~' || parts.length <= 2 && parts[0] === 'Users') return { key: 'その他', name: 'その他' };
  // 深いフォルダから順に表を引く(下の階層も同じプロジェクトに入る)
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const label = map[parts[i]];
    if (label) return { key: label, name: label };
  }
  const base = parts[parts.length - 1] || 'その他';
  return { key: base, name: base };
}

// ── 中身で束ねる (2026-09-24) ──
// 本人: 「その他に 32 個溜まって、そこから探している」。全タブを ~ から開くので cwd では
// 全部その他に落ちていた。main が会話の記録から束ね先を判定する(src/project-classify.js)。
// 優先: 本人が右クリックで移したもの > フォルダの表 > 中身の判定 > フォルダ名 > その他
let TAB_CLASS = {};          // sessionId -> { project, source }
// ── 自分で立てるプロジェクト (2026-09-24) ──────────────────────────
// 本人: 「ChatGPT や Claude, Grok のように、プロジェクトを立ててコンテクストを共有したい」
// 中身は main 側(project-create)。一覧は ~/.claude-code-app/projects.json(「下ごしらえ」画面と同じ表)。
let MY_PROJECTS = [];
async function loadMyProjects() {
  try {
    if (!window.api || !window.api.projectsList) return;
    const list = await window.api.projectsList();
    MY_PROJECTS = Array.isArray(list) ? list.filter(x => x && x.name && x.path) : [];
    renderProjbar();
  } catch (_) { /* 一覧が読めなくても左メニューは動く */ }
}
function myProjectOf(session) {
  const cwd = String((session && session.cwd) || '').replace(/\/+$/, '');
  if (!cwd) return null;
  let best = null;
  for (const pj of MY_PROJECTS) {
    const root = String(pj.path).replace(/\/+$/, '');
    if ((cwd === root || cwd.startsWith(root + '/')) && (!best || root.length > best.path.length)) best = pj;
  }
  return best;
}
function projectDialog() {
  let dlg = document.getElementById('proj-dlg');
  if (dlg) return dlg;
  dlg = document.createElement('div');
  dlg.id = 'proj-dlg';
  dlg.hidden = true;
  dlg.innerHTML = `<div class="box">
    <h3 class="t"></h3>
    <div class="create-only">
      <label>名前</label><input type="text" class="name" placeholder="例: 論文A、授業準備、新しいアプリ" maxlength="60">
      <label>場所(フォルダ)</label>
      <div class="row"><input type="text" class="dir" placeholder="空なら ~/Projects/名前 に新しく作ります"><button class="pick">既存のフォルダを選ぶ</button></div>
      <div class="note">既にあるアプリのフォルダを選べば、そのフォルダがプロジェクトになります。</div>
    </div>
    <label>指示(このプロジェクトの会話で、毎回 AI に伝えておくこと)</label>
    <textarea class="ins" placeholder="例: 授業スライドは原本の文言のまま。学生向けの文は「知ってる側」の口調にしない。"></textarea>
    <div class="note">CLAUDE.md として保存されます。Codex と Gemini も同じ指示を読みます(Claude 限定のときは読ませません)。資料はフォルダの「資料」に置くと、全部の会話から見えます。</div>
    <div class="create-only"><label style="display:flex;gap:6px;align-items:center;margin-top:10px"><input type="checkbox" class="conly"> Claude 限定(Codex・Gemini には指示を渡さない)</label></div>
    <div class="err"></div>
    <div class="btns"><button class="cancel">やめる</button><button class="primary ok"></button></div>
  </div>`;
  document.body.appendChild(dlg);
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.hidden = true; });
  dlg.querySelector('.cancel').addEventListener('click', () => { dlg.hidden = true; });
  dlg.querySelector('.pick').addEventListener('click', async () => {
    try { const f = await window.api.harnessPickFolder(); if (f) dlg.querySelector('.dir').value = (f.path || f); } catch (_) { /* 手で入れてもらう */ }
  });
  return dlg;
}
async function openProjectDialog(kind, pj) {
  const dlg = projectDialog();
  const err = dlg.querySelector('.err'); err.textContent = '';
  const ins = dlg.querySelector('.ins');
  dlg.querySelectorAll('.create-only').forEach(x => { x.hidden = kind !== 'create'; });
  if (kind === 'create') {
    dlg.querySelector('.t').textContent = '新しいプロジェクト';
    dlg.querySelector('.ok').textContent = '作る';
    dlg.querySelector('.name').value = ''; dlg.querySelector('.dir').value = ''; ins.value = '';
    dlg.querySelector('.conly').checked = false;
  } else {
    dlg.querySelector('.t').textContent = `「${pj.name}」の指示`;
    dlg.querySelector('.ok').textContent = '保存';
    ins.value = '';
    try { const r = await window.api.harnessReadClaudeMd(pj.path); ins.value = (r && r.content) || ''; } catch (_) { /* 空で開く */ }
  }
  const okBtn = dlg.querySelector('.ok');
  const fresh = okBtn.cloneNode(true);          // 前回の押し先を外す
  okBtn.replaceWith(fresh);
  fresh.addEventListener('click', async () => {
    err.textContent = '';
    if (kind === 'create') {
      const r = await window.api.projectCreate({
        name: dlg.querySelector('.name').value, dir: dlg.querySelector('.dir').value,
        instructions: ins.value, claudeOnly: dlg.querySelector('.conly').checked,
      });
      if (!r || !r.ok) { err.textContent = (r && r.error) || '作れませんでした'; return; }
      dlg.hidden = true;
      PROJ_LABELS = {};                          // 束ね方の表が増えたので読み直す
      if (typeof loadProjLabels === 'function') loadProjLabels();
      await loadMyProjects();
    } else {
      const r = await window.api.harnessWriteClaudeMd(pj.path, ins.value);
      if (!r || r.success === false) { err.textContent = (r && r.error) || '保存できませんでした'; return; }
      dlg.hidden = true;
    }
  });
  dlg.hidden = false;
  setTimeout(() => (kind === 'create' ? dlg.querySelector('.name') : ins).focus(), 30);
}

function groupOf(session) {
  const c = TAB_CLASS[session && session.id];
  if (c && c.source === 'manual' && c.project) return { key: c.project, name: c.project };
  // 自分で立てたプロジェクトのフォルダの中で開いた会話は、そのプロジェクトに入れる(いちばん深く一致したもの)
  const mine = myProjectOf(session);
  if (mine) return { key: mine.name, name: mine.name };
  const byCwd = projectOf(session);
  if (byCwd.key !== 'その他' && PROJ_LABELS[String(session.cwd || '').split('/').filter(Boolean).pop()]) return byCwd;
  if (c && c.project) return { key: c.project, name: c.project };
  return byCwd;
}
async function refreshTabClass() {
  if (!window.api || !window.api.classifyTabs) return;
  let res;
  try { res = await window.api.classifyTabs(); } catch (_) { return; }
  if (!res || typeof res !== 'object') return;
  let changed = false;
  for (const [sid, c] of Object.entries(res)) {
    const prev = TAB_CLASS[sid];
    if (!prev || prev.project !== c.project || prev.source !== c.source) changed = true;
    // 「Claude Code」のままだったタブに、題名か最初の依頼から付けた名前を映す
    if (c.name) {
      tabs.forEach((t) => {
        if (t.session && t.session.id === sid) {
          t.session.name = c.name;
          const el = t.tabEl && t.tabEl.querySelector('.tname');
          if (el) el.textContent = c.name;
          changed = true;
        }
      });
    }
  }
  TAB_CLASS = res;
  if (changed) renderProjbar();
}

// 右クリックで束ね先を手で決める。一度決めたら自動判定より必ず勝つ
let projMenuEl = null;
function closeProjMenu() { if (projMenuEl) { projMenuEl.remove(); projMenuEl = null; } }
async function openProjMenu(sid, x, y) {
  closeProjMenu();
  let names = [];
  try { names = await window.api.projectNames(); } catch (_) { /* 候補なしでも新しい名前は付けられる */ }
  const cur = TAB_CLASS[sid] || {};
  const m = document.createElement('div');
  m.id = 'proj-menu';
  const head = document.createElement('div');
  head.className = 'pm-head';
  head.textContent = 'このタブを入れるプロジェクト';
  m.appendChild(head);
  const pick = async (project) => {
    closeProjMenu();
    const r = await window.api.assignProject(sid, project);
    if (r && r.ok === false && r.error) setStatus('ended', r.error);
    await refreshTabClass();
    renderProjbar();
  };
  for (const n of names) {
    const b = document.createElement('button');
    b.textContent = n;
    if (cur.project === n) b.classList.add('cur');
    b.addEventListener('click', () => pick(n));
    m.appendChild(b);
  }
  const input = document.createElement('input');
  input.placeholder = '新しい名前を入れて Enter';
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && input.value.trim()) pick(input.value.trim());
    if (e.key === 'Escape') closeProjMenu();
  });
  m.appendChild(input);
  if (cur.source === 'manual') {
    const back = document.createElement('button');
    back.className = 'pm-auto';
    back.textContent = '自動の判定に戻す';
    back.addEventListener('click', () => pick(null));
    m.appendChild(back);
  }
  // PDF ビューアはタブごとに切り替える(1本 約300MB なので普段は切っておく)
  let pdfState = null;
  try { pdfState = await window.api.getTabPdf(sid); } catch (_) { /* 古い版の main なら出さない */ }
  if (pdfState) {
    const pdfBtn = document.createElement('button');
    pdfBtn.className = 'pm-auto';
    pdfBtn.textContent = pdfState.pdf ? 'PDFビューアを切る(このタブを再起動)' : 'PDFビューアを使う(このタブを再起動)';
    pdfBtn.addEventListener('click', async () => {
      closeProjMenu();
      const r = await window.api.setTabPdf(sid, !pdfState.pdf);
      if (r && r.ok) setStatus('ready', r.pdf ? 'このタブでPDFビューアを使えるようにしました' : 'このタブのPDFビューアを切りました');
      else setStatus('ended', (r && r.error) || 'PDFビューアを切り替えられませんでした');
    });
    m.appendChild(pdfBtn);
  }
  // 連携は必要なときにつなぐ。つないだ状態はタブごとに覚える
  let connectorStates = null;
  try { connectorStates = await window.api.getTabConnectors(sid); } catch (_) { /* 古い版の main なら出さない */ }
  for (const c of connectorStates || []) {
    const btn = document.createElement('button');
    btn.className = 'pm-auto';
    btn.textContent = c.on ? `${c.label} を切る(このタブを再起動)` : `${c.label} をつなぐ(このタブを再起動)`;
    btn.addEventListener('click', async () => {
      closeProjMenu();
      const r = await window.api.setTabConnector(sid, c.key, !c.on);
      if (r && r.ok) setStatus('ready', c.on ? `このタブの ${c.label} を切りました` : `このタブで ${c.label} をつなぎました`);
      else setStatus('ended', (r && r.error) || `${c.label} を切り替えられませんでした`);
    });
    m.appendChild(btn);
  }
  document.body.appendChild(m);
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, window.innerWidth - r.width - 8) + 'px';
  m.style.top = Math.min(y, window.innerHeight - r.height - 8) + 'px';
  projMenuEl = m;
}
// ⚠️ タイマーと登録は起動時(startAutoSave の隣)から呼ぶ。読み込んだだけで回り出すと、
//    読み込み確認のテストが終わらなくなる(実際に踏んだ)
// 左メニューと右のコマンド欄の幅を、境目のつまみで変える (2026-09-24 本人「window のわくも調整できるように」)
// 幅は localStorage に残す。ダブルクリックで元の幅。⚠️ 起動時(startTabClassify の隣)から呼ぶ
function makeSideGrip(target, { key, side, min, max }) {
  if (!target || !target.parentElement) return;
  const grip = document.createElement('div');
  grip.className = 'side-grip';
  grip.id = `${target.id}-grip`;
  grip.title = 'ドラッグで幅を変える(ダブルクリックで戻す)';
  // 左メニューはつまみを右に、右の欄はつまみを左に置く
  target.parentElement.insertBefore(grip, side === 'left' ? target.nextSibling : target);
  const refit = () => tabs.forEach(t => { try { t.fit.fit(); } catch (_) {} });
  const clamp = (w) => Math.max(min, Math.min(Math.round(window.innerWidth * max), Math.round(w)));
  try { const saved = Number(localStorage.getItem(key)); if (saved > 0) target.style.width = clamp(saved) + 'px'; } catch (_) {}
  grip.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startX = e.clientX, startW = target.getBoundingClientRect().width;
    document.body.classList.add('side-resizing');
    const move = (ev) => {
      const dx = ev.clientX - startX;
      target.style.width = clamp(side === 'left' ? startW + dx : startW - dx) + 'px';
      refit();
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      document.body.classList.remove('side-resizing');
      try { localStorage.setItem(key, String(Math.round(target.getBoundingClientRect().width))); } catch (_) {}
      refit();
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
  grip.addEventListener('dblclick', () => {
    target.style.width = '';
    try { localStorage.removeItem(key); } catch (_) {}
    refit();
  });
}

function startTabClassify() {
  makeSideGrip(document.getElementById('projbar'), { key: 'ariya:projbarWidth', side: 'left', min: 150, max: 0.5 });
  makeSideGrip(document.getElementById('sidebar'), { key: 'ariya:sidebarWidth', side: 'right', min: 160, max: 0.5 });
  document.addEventListener('mousedown', (e) => { if (projMenuEl && !projMenuEl.contains(e.target)) closeProjMenu(); });
  document.addEventListener('contextmenu', (e) => {
    const tabEl = e.target.closest && e.target.closest('#sb-projects .tab');
    if (!tabEl || !tabEl.dataset.sid) return;
    e.preventDefault();
    openProjMenu(tabEl.dataset.sid, e.clientX, e.clientY);
  });
  setTimeout(refreshTabClass, 1500);
  setInterval(refreshTabClass, 20 * 1000);
}

// 会話の一覧を作り直す。タブが増減・改名・フォルダ変更のたびに呼ぶ。
function renderProjbar() {
  const host = document.getElementById('sb-projects');
  if (!host) return;
  // 今どの塊が開いていたかを覚えておく(作り直しで閉じないように)
  const openKeys = new Set([...host.querySelectorAll('.proj[open]')].map(d => d.dataset.key));
  // 前回描いた塊。これに無い塊(= 新しくできた塊)は開いて出す(9/24: 作ったプロジェクトが閉じて出た)
  const seenKeys = new Set([...host.querySelectorAll('.proj')].map(d => d.dataset.key));
  const activeTab = tabs.get(activeId);
  const groups = new Map();
  tabs.forEach((t) => {
    const p = groupOf(t.session);
    if (!groups.has(p.key)) groups.set(p.key, { name: p.name, items: [] });
    groups.get(p.key).items.push(t);
  });
  // 自分で立てたプロジェクトは、会話が 0 件でも左に残す(ChatGPT/Claude のプロジェクトと同じ)
  for (const pj of MY_PROJECTS) if (!groups.has(pj.name)) groups.set(pj.name, { name: pj.name, items: [] });
  host.textContent = '';
  // 自分で立てたものを上に。その中と残りは、会話の多い順・名前順
  const isMine = (k) => MY_PROJECTS.some(x => x.name === k);
  const sorted = [...groups.entries()].sort((a, b) =>
    (isMine(b[0]) - isMine(a[0])) || b[1].items.length - a[1].items.length || a[1].name.localeCompare(b[1].name, 'ja'));
  for (const [key, g] of sorted) {
    const d = document.createElement('details');
    d.className = 'proj';
    d.dataset.key = key;
    // 初回は全部開く。2 回目からは本人が閉じた状態を守る
    d.open = openKeys.size === 0 ? true
      : openKeys.has(key) || !seenKeys.has(key) || (!!activeTab && g.items.includes(activeTab));
    const live = g.items.some(t => !t.session.exited);
    const sum = document.createElement('summary');
    sum.innerHTML = `${live ? '<span class="proj-live"></span>' : ''}<span class="proj-name"></span><span class="proj-count">${g.items.length}</span>`;
    sum.querySelector('.proj-name').textContent = g.name;
    const pj = MY_PROJECTS.find(x => x.name === key);
    if (pj) {
      d.classList.add('mine');
      const act = (label, title, fn, always) => {
        const b = document.createElement('button');
        b.className = 'proj-act' + (always ? ' always' : '');
        b.textContent = label; b.title = title;
        // ⚠️ summary の中のボタンは、押すと開閉まで起きる。止める
        b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); fn(); });
        sum.appendChild(b);
      };
      act('＋', pj.claudeOnly ? 'このプロジェクトで新しい会話(Claude 限定)' : `このプロジェクトで新しい会話(${currentMode})`,
        () => newTab(pj.claudeOnly ? 'claude' : currentMode, pj.path), true);
      act('指示', 'このプロジェクトの会話に毎回伝える指示を見る・直す', () => openProjectDialog('edit', pj));
    }
    d.appendChild(sum);
    if (!g.items.length) {
      const e = document.createElement('div');
      e.className = 'proj-empty';
      e.textContent = 'まだ会話がありません。＋で始めます';
      d.appendChild(e);
    }
    for (const t of g.items) d.appendChild(t.tabEl);   // ⚠️ 移すだけ。作り直さない
    host.appendChild(d);
  }
  renderProjbarSwitch();
}

// 今見ている会話のエンジンを変える口。上の #mode-toggle と同じ処理を呼ぶ(機能は減らさない)
function renderProjbarSwitch() {
  const host = document.getElementById('sb-switch');
  if (!host) return;
  const engines = [['claude', 'Claude'], ['codex', 'Codex'], ['gemini', 'Gemini'], ['grok', 'Grok'], ['shell', '端末']];
  host.textContent = '';
  const cur = tabs.get(activeId);
  for (const [mode, label] of engines) {
    const b = document.createElement('button');
    b.textContent = label;
    b.dataset.mode = mode;
    if (cur && cur.session.mode === mode) b.classList.add('active');
    b.addEventListener('click', () => { switchSessionMode(mode); });
    host.appendChild(b);
  }
  // 新しい会話を開くときのエンジン
  document.querySelectorAll('.sb-eng').forEach(x => x.classList.toggle('active', x.dataset.eng === currentMode));
}

(function initProjbar() {
  // ⚠️ このファイルは test でも素読みされる(renderer-scripts-load.test.js)。
  //    body や localStorage が無い場所で落ちないように、先に無ければ何もしない
  if (typeof document === 'undefined' || !document.body) return;
  let off = false;
  try { off = localStorage.getItem('ariya:projbar') === 'off'; } catch (_) { off = false; }
  document.body.dataset.projbar = off ? 'off' : 'on';
  // ⚠️ しまう口だけあって戻す口が無く、一度「‹」を押すと二度と出せなかった(2026-09-23 本人の画面で実際に起きた)。
  //    上のバーの ☰ と Cmd+B で、どちらの向きにも切り替えられるようにする
  const toggle = () => {
    const now = document.body.dataset.projbar === 'off' ? 'on' : 'off';
    document.body.dataset.projbar = now;
    try { localStorage.setItem('ariya:projbar', now); } catch (_) { /* 保存できなくても動く */ }
    tabs.forEach(t => { try { t.fit.fit(); } catch (_) {} });
    if (now === 'on') renderProjbar();
  };
  const collapse = document.getElementById('sb-collapse');
  if (collapse) collapse.addEventListener('click', toggle);
  const reopen = document.getElementById('projbar-open');
  if (reopen) reopen.addEventListener('click', toggle);
  document.addEventListener('keydown', (e) => {
    if (e.metaKey && !e.shiftKey && !e.altKey && (e.key === 'b' || e.key === 'B')) { e.preventDefault(); toggle(); }
  });
  const add = document.getElementById('sb-new');
  if (add) add.addEventListener('click', () => { newTab(currentMode); });
  const addProj = document.getElementById('sb-newproj');
  if (addProj) addProj.addEventListener('click', () => { openProjectDialog('create'); });
  loadMyProjects();
  document.querySelectorAll('.sb-eng').forEach(b => {
    b.addEventListener('click', () => {
      currentMode = b.dataset.eng;
      document.querySelectorAll('.sb-eng').forEach(x => x.classList.toggle('active', x === b));
    });
  });
  loadProjLabels();
  // 起動直後はまだタブが無いことがあるので、少し置いてから一度描く
  setTimeout(renderProjbar, 600);
})();


// ── 音声ボタンは 1 つだけ。今の入力欄の中へ移す (2026-09-23) ──────────
// 本人: 「音声のやりとり、音声入力、チャットの入力もその方が分かりやすい」
// それまで波形ボタン(音声モード)は端末の入力欄にしか無く、チャットに切り替えると消えていた。
// ⚠️ ボタンは作り直さない(複製すると id が重なり、既存の handler が片方にしか付かない)。
//    同じ要素を、今表示されている入力欄の中へ動かすだけ。
function placeVoiceButton() {
  const btn = document.getElementById('voice-talk-btn');
  if (!btn) return;
  const inChat = document.body.dataset.ui === 'chat';
  const host = inChat ? document.getElementById('chat-compose')
    : (document.body.dataset.ui === 'builder' ? document.getElementById('builder-input-row')
      : document.getElementById('input-row'));
  if (!host || btn.parentElement === host) return;
  // 送信ボタンの手前に置く(ChatGPT と同じ並び: 文字 → マイク → 波形 → 送信)
  const send = host.querySelector('#chat-send-btn, #send-btn, #builder-send-btn');
  if (send) host.insertBefore(btn, send); else host.appendChild(btn);
}


// ── 過去の会話と画面 (2026-09-25) ─────────────────────────────────
// 本人: 「今開いているタブも過去のものも、再起動後に resume できるように」「会話 ID が無くても読み返せるように」
// 上の段 = 会話に戻れる過去のタブ(バックアップにあって記録も残っているもの)
// 下の段 = 保管した画面(閉じた・再起動した・エンジンを替えた時の画面)。読むだけで開く。会話 ID があれば戻れる
function histDialog() {
  let dlg = document.getElementById('hist-dlg');
  if (dlg) return dlg;
  dlg = document.createElement('div');
  dlg.id = 'hist-dlg';
  dlg.hidden = true;
  dlg.innerHTML = `<div class="box">
    <div class="top"><h3>過去の会話と画面</h3><input type="text" class="q" placeholder="名前・場所で絞る"><button class="back" hidden>一覧に戻る</button><button class="close">閉じる</button></div>
    <div class="list"></div><div class="viewer"></div></div>`;
  document.body.appendChild(dlg);
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.hidden = true; });
  dlg.querySelector('.close').addEventListener('click', () => { dlg.hidden = true; });
  dlg.querySelector('.back').addEventListener('click', () => { dlg.classList.remove('reading'); dlg.querySelector('.back').hidden = true; });
  dlg.querySelector('.q').addEventListener('input', () => renderHistList(dlg));
  return dlg;
}
let HIST = { past: [], archive: [] };
function histWhen(iso) {
  try { const d = new Date(iso); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; } catch (_) { return ''; }
}
function histWhere(cwd) {
  const p = projectOf({ cwd });
  return p && p.name ? p.name : '';
}
async function resumeConversation(x) {
  try {
    const session = await window.api.createSession({ mode: x.mode || 'claude', cwd: x.cwd || undefined, name: x.name || undefined, conversationId: x.conversationId });
    addTab(session);
    if (typeof renderProjbar === 'function') renderProjbar();
    const d = document.getElementById('hist-dlg'); if (d) d.hidden = true;
  } catch (e) { console.error('resume failed', e); }
}
async function readArchived(dlg, x) {
  const r = await window.api.bufferArchiveRead(x.file);
  const v = dlg.querySelector('.viewer');
  v.textContent = '';
  dlg.classList.add('reading');
  dlg.querySelector('.back').hidden = false;
  if (!r || !r.ok) { v.textContent = (r && r.error) || '読めませんでした'; return; }
  // 端末の画面として描き直す(色や罫線の制御文字をそのまま解釈させる)。書き込みはできない
  const term = new Terminal({ disableStdin: true, scrollback: 50000, convertEol: true, fontSize: 13,
    fontFamily: "'Menlo', 'Monaco', monospace", theme: { background: '#ffffff', foreground: '#1f2328', selectionBackground: '#b6d7ff' } });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(v);
  try { fit.fit(); } catch (_) {}
  term.write(r.text);
}
function renderHistList(dlg) {
  const q = (dlg.querySelector('.q').value || '').trim().toLowerCase();
  const hit = (x) => !q || `${x.name} ${x.cwd} ${histWhere(x.cwd)}`.toLowerCase().includes(q);
  const list = dlg.querySelector('.list');
  list.textContent = '';
  const section = (title, rows, build) => {
    const h = document.createElement('h4'); h.textContent = title; list.appendChild(h);
    if (!rows.length) { const e = document.createElement('div'); e.className = 'row'; e.textContent = 'ありません'; list.appendChild(e); return; }
    rows.forEach(x => list.appendChild(build(x)));
  };
  const row = (x, when, btns) => {
    const r = document.createElement('div'); r.className = 'row';
    const n = document.createElement('span'); n.className = 'n'; n.textContent = x.name || '(名前なし)'; n.title = x.cwd || '';
    const m = document.createElement('span'); m.className = 'm'; m.textContent = [histWhere(x.cwd), x.mode, when].filter(Boolean).join(' · ');
    r.append(n, m);
    for (const [label, fn] of btns) { const b = document.createElement('button'); b.textContent = label; b.addEventListener('click', fn); r.appendChild(b); }
    return r;
  };
  section('会話に戻れる過去のタブ', HIST.past.filter(hit), (x) => row(x, histWhen(x.when), [['会話に戻る', () => resumeConversation(x)]]));
  section('保管した画面(読むだけ。会話 ID があれば戻れる)', HIST.archive.filter(hit), (x) => {
    const btns = [['読む', () => readArchived(dlg, x)]];
    if (x.conversationId) btns.push(['会話に戻る', () => resumeConversation(x)]);
    const why = { closed: '閉じた', restart: '再起動', 'mode-switch': 'エンジン切替', orphan: '取り残し' }[x.why] || '';
    return row(x, `${histWhen(x.archivedAt)} ${why}`, btns);
  });
}
async function openHistory() {
  const dlg = histDialog();
  dlg.classList.remove('reading');
  dlg.querySelector('.back').hidden = true;
  dlg.querySelector('.list').textContent = '読み込み中…';
  dlg.hidden = false;
  try {
    const [past, archive] = await Promise.all([
      window.api.pastTabs ? window.api.pastTabs() : [],
      window.api.bufferArchiveList ? window.api.bufferArchiveList() : [],
    ]);
    HIST = { past: past || [], archive: archive || [] };
  } catch (_) { HIST = { past: [], archive: [] }; }
  renderHistList(dlg);
}
(function initHistory() {
  if (typeof document === 'undefined' || !document.body) return;
  const b = document.getElementById('sb-history');
  if (b) b.addEventListener('click', openHistory);
})();

// ── あなた待ち・Cmd+K・Dock の数 (2026-11-16 本人「タブが多いと探しにくい」) ──
// 許可・選択を待っているタブ (main が状態を知っている) と、見ていない間に返事が来たタブ
// (.tab-badge が付いたもの) を左メニューのいちばん上に集める。押すとそのタブへ移る。
// Cmd+K はタブの名前・フォルダで探して移る。Dock のアイコンには待っている数を出す。
let tabStatesById = new Map();
let lastAttentionCount = -1;

function waitingTabs() {
  const out = [];
  tabs.forEach((t, id) => {
    if (id === activeId) return;
    const state = tabStatesById.get(id);
    const badge = t.tabEl && t.tabEl.querySelector('.tab-badge.visible');
    if (state === 'permission') out.push({ id, t, why: '許可・選択を待っています', rank: 0 });
    else if (badge) out.push({ id, t, why: badge.classList.contains('approval') ? '許可を待っています' : '返事が来ました', rank: badge.classList.contains('approval') ? 0 : 1 });
  });
  return out.sort((a, b) => a.rank - b.rank);
}

function renderWaiting() {
  const host = document.getElementById('sb-waiting');
  const list = waitingTabs();
  if (host) {
    host.textContent = '';
    host.hidden = !list.length;
    if (list.length) {
      const head = document.createElement('div');
      head.className = 'sbw-head';
      head.textContent = `🔔 あなた待ち ${list.length}`;
      host.appendChild(head);
      for (const w of list) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'sbw-row' + (w.rank === 0 ? ' urgent' : '');
        const name = document.createElement('span');
        name.className = 'sbw-name';
        name.textContent = w.t.session.name || '(名前なし)';
        const why = document.createElement('span');
        why.className = 'sbw-why';
        why.textContent = w.why;
        row.append(name, why);
        row.addEventListener('click', () => switchTab(w.id));
        host.appendChild(row);
      }
    }
  }
  if (list.length !== lastAttentionCount && window.api.setAttentionCount) {
    lastAttentionCount = list.length;
    window.api.setAttentionCount(list.length).catch(() => {});
  }
}

function openTabJump() {
  const wrap = document.getElementById('tab-jump');
  const input = document.getElementById('tab-jump-input');
  const listEl = document.getElementById('tab-jump-list');
  if (!wrap || !input || !listEl) return;
  let sel = 0;
  let rows = [];
  const draw = () => {
    const q = input.value.trim().toLowerCase();
    const waiting = new Set(waitingTabs().map((w) => w.id));
    rows = [...tabs.entries()]
      .filter(([, t]) => !q || `${t.session.name || ''} ${t.session.cwd || ''}`.toLowerCase().includes(q))
      .sort((a, b) => (waiting.has(b[0]) - waiting.has(a[0])))
      .slice(0, 40);
    sel = Math.min(sel, Math.max(0, rows.length - 1));
    listEl.textContent = '';
    rows.forEach(([id, t], i) => {
      const r = document.createElement('div');
      r.className = 'tj-row' + (i === sel ? ' sel' : '') + (id === activeId ? ' current' : '');
      const n = document.createElement('span');
      n.className = 'tj-name';
      n.textContent = `${waiting.has(id) ? '🔔 ' : ''}${t.session.name || '(名前なし)'}`;
      const c = document.createElement('span');
      c.className = 'tj-cwd';
      c.textContent = (t.session.cwd || '').split('/').filter(Boolean).pop() || '';
      r.append(n, c);
      r.addEventListener('mousedown', (e) => { e.preventDefault(); go(i); });
      listEl.appendChild(r);
    });
    if (!rows.length) { const e = document.createElement('div'); e.className = 'tj-empty'; e.textContent = '当てはまるタブはありません'; listEl.appendChild(e); }
  };
  const close = () => { wrap.hidden = true; input.onkeydown = null; input.oninput = null; };
  const go = (i) => { const r = rows[i]; close(); if (r) switchTab(r[0]); };
  input.value = '';
  wrap.hidden = false;
  draw();
  input.focus();
  input.oninput = () => { sel = 0; draw(); };
  input.onkeydown = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(rows.length - 1, sel + 1); draw(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(0, sel - 1); draw(); }
    else if (e.key === 'Enter') { e.preventDefault(); go(sel); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  };
  wrap.onmousedown = (e) => { if (e.target === wrap) close(); };
}

function startWaiting() {
  if (typeof document === 'undefined' || !window.api || !window.api.tabStates) return;
  const refresh = async () => {
    try { tabStatesById = new Map((await window.api.tabStates()).map((x) => [x.id, x.state])); } catch (_) {}
    renderWaiting();
  };
  setInterval(refresh, 3000);
  setTimeout(refresh, 1500);
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      const wrap = document.getElementById('tab-jump');
      if (wrap && !wrap.hidden) wrap.hidden = true; else openTabJump();
    }
  }, true);
}
