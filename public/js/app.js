/* plife — client-side application logic */
(() => {
  'use strict';

  // ------------------------------------------------------------------ state
  const state = {
    sessions: [],
    currentId: null,
    currentMessages: [],
    streaming: false,
    settings: { temperature: 0.7, top_p: 0.95, max_tokens: 2048, advanced: true },
    // Reasoning effort/visibility controller (Off|Default|Low|Medium|High),
    // persisted; 'off' hides thinking panels AND asks the backend to disable
    // reasoning (reasoning_effort:'none' / no budget). Migrates the earlier
    // binary pagent.showReasoning preference ('0' -> off).
    reasoningLevel: (() => {
      try {
        const v = localStorage.getItem('pagent.reasoningLevel');
        if (v && ['off', 'default', 'low', 'medium', 'high'].includes(v)) return v;
        if (localStorage.getItem('pagent.showReasoning') === '0') return 'off';
        return 'default';
      } catch { return 'default'; }
    })(),
    context: { window: 8192, inputTokens: 0, outputTokens: 0, source: 'estimated' },
    // Per-session reported usage: sessionId -> {prompt_tokens,
    // completion_tokens} as reported by llama at the end of that session's
    // LAST turn. Kept per session (NOT one global slot) and persisted with
    // the session record so the context pill survives session switches and
    // reloads: switching away and back must show the session's own real
    // token total, never a stale/estimated fallback.
    sessionUsage: {},
    pendingDeleteId: null, // session awaiting inline delete confirmation
    abortController: null, // AbortController for the active stream
    // Per-session active-turn registry: sessionId -> stream record while a
    // request is running for that session (see sendMessage/reattachStreamUI).
    // A stream keeps consuming into its record even while the user views
    // another session — switching back re-attaches the buffers to fresh DOM.
    activeStreams: {},
    view: 'chat', // 'chat' | 'files' — which panel is shown in the main area
    fsDir: '', // current directory in the File Explorer (workspace-relative; '' = root)
    attachments: [], // [{ id, name, size }] queued for the next chat message
    // Models-panel accordion: per-category ('cloud'|'local'|'cascade') open
    // state. null until the first render, which seeds it smartly (only the
    // section holding the active model or a cascade role expands); the
    // delegated toggle handler updates it after that, so re-renders preserve
    // the user's manual choices.
    modelsSections: null,
    // Models-panel tabs: 'models' | 'templates'.
    modelsTab: 'models',
    // Launch-template cache [{ id, name, description, builtin, args }].
    templates: [],
    // Split workspace: chat pane (left) + one tool view (right).
    // splitTool = the tool open in the right pane; preSplitView remembers
    // the single-pane view to restore when the split closes; splitOpen,
    // splitTool, splitSwapped + splitChatPx survive reloads via localStorage,
    // and restoreWorkspaceState() replays them at boot (splitTool is
    // validated there against SPLIT_TOOLS, which is defined below this object).
    split: false,
    splitOpen: (() => {
      try { return localStorage.getItem('pagent.splitOpen') === '1'; } catch { return false; }
    })(),
    splitTool: (() => {
      try { return localStorage.getItem('pagent.splitTool') || ''; } catch { return ''; }
    })(),
    preSplitView: null,
    splitSwapped: (() => {
      try { return localStorage.getItem('pagent.splitSwapped') === '1'; } catch { return false; }
    })(),
    splitChatPx: (() => {
      try {
        const v = Number(localStorage.getItem('pagent.splitChatPx'));
        return Number.isFinite(v) && v > 0 ? v : null;
      } catch { return null; }
    })(),
    // Sidebar Tools section: true = collapsed. localStorage
    // 'pagent.toolsCollapsed'  ('1' collapsed / '0' expanded; absent = HTML
    // default). Recorded by the delegated accordion handler; replayed at boot
    // by restoreWorkspaceState().
    toolsCollapsed: (() => {
      try { return localStorage.getItem('pagent.toolsCollapsed') === '1'; } catch { return false; }
    })(),
  };

  // ------------------------------------------------------------- dom refs
  const $ = (sel) => document.querySelector(sel);
  const messagesEl = $('#messages');
  const emptyStateEl = $('#emptyState');
  const sessionListEl = $('#sessionList');
  const promptInput = $('#promptInput');
  const sendBtn = $('#sendBtn');
  const genTimerEl = $('#genTimer');
  const skillPickerEl = $('#skillPicker');
  const statusDot = $('#statusDot');
  const statusText = $('#statusText');
  const statusPill = $('#statusPill');
  const modelStatusMenu = $('#modelStatusMenu');
  const msmDot = $('#msmDot');
  const msmName = $('#msmName');
  const msmPhase = $('#msmPhase');
  const msmDetail = $('#msmDetail');
  const msmMemory = $('#msmMemory');
  const msmWarmupBtn = $('#msmWarmupBtn');
  const msmEjectBtn = $('#msmEjectBtn');
  const msmManageBtn = $('#msmManageBtn');
  const ramRings = document.querySelectorAll('.metric-ring.ram');
  const ramPcts = document.querySelectorAll('.metric-pct.ram');
  const ramPills = document.querySelectorAll('.metric-pill.ram');
  const cpuRings = document.querySelectorAll('.metric-ring.cpu');
  const cpuPcts = document.querySelectorAll('.metric-pct.cpu');
  const cpuPills = document.querySelectorAll('.metric-pill.cpu');
  const contextBtn = $('#contextBtn');
  const contextRing = $('#contextRing');
  const contextSummary = $('#contextSummary');
  const contextPopover = $('#contextPopover');
  const settingsPopover = $('#settingsPopover');
  const reasoningMenu = $('#reasoningMenu');
  const reasoningLevelLabel = $('#reasoningLevelLabel');
  const genSettingsBtn = $('#genSettingsBtn');
  const tempRange = $('#tempRange');
  const tempVal = $('#tempVal');
  const toppRange = $('#toppRange');
  const toppVal = $('#toppVal');
  const maxTokensInput = $('#maxTokensInput');
  const resetSettingsBtn = $('#resetSettings');
  const advParamsToggle = $('#advParamsToggle');
  const advParamsHint = $('#advParamsHint');

  // File Explorer / Skills / view-switching refs
  const fileExplorerViewEl = $('#fileExplorerView');
  const skillsViewEl = $('#skillsView');
  const fileExplorerBtn = $('#fileExplorerBtn');
  const skillsBtn = $('#skillsBtn');
  const fsList = $('#fsList');
  const fsBreadcrumb = $('#fsBreadcrumb');
  const fsBackChat = $('#fsBackChat');
  const skillsListEl = $('#skillsList');
  const skillsBackChat = $('#skillsBackChat');
  const skillsRefresh = $('#skillsRefresh');

  // Split workspace refs (chat pane + resizable tool pane)
  const splitRootEl = $('#splitRoot');
  const chatPaneEl = $('#chatPane');
  const toolPaneEl = $('#toolPane');
  const splitDividerEl = $('#splitDivider');
  const splitToolHeaderEl = $('#splitToolHeader');
  const splitToolNameEl = $('#splitToolName');
  const splitToolSwitcherEl = $('#splitToolSwitcher');
  const splitSwapBtnEl = $('#splitSwapBtn');
  const splitCloseBtnEl = $('#splitCloseBtn');
  const splitToggleBtnEl = $('#splitToggleBtn');

  // Memory view refs (two-tier: global vector facts + workspace MEMORY.md)
  const memoryBtn = $('#memoryBtn');
  const memoryViewEl = $('#memoryView');
  const memoryRefresh = $('#memoryRefresh');
  const memFactsList = $('#memFactsList');
  const memCount = $('#memCount');
  const memSearchInput = $('#memSearchInput');
  const memSearchClear = $('#memSearchClear');
  const memAddFact = $('#memAddFact');
  const memAddCategory = $('#memAddCategory');
  const memAddBtn = $('#memAddBtn');
  const memWsEditor = $('#memWsEditor');
  const memWsSave = $('#memWsSave');
  const memWsClear = $('#memWsClear');
  const memWsStatus = $('#memWsStatus');
  const memWsFlash = $('#memWsFlash');

  // Models view + editor modal refs
  const modelsViewEl = $('#modelsView');
  const modelsBtn = $('#modelsBtn');
  const modelsListEl = $('#modelsList');
  const modelsBackChat = $('#modelsBackChat');
  const modelsRefresh = $('#modelsRefresh');
  const modelsAddBtn = $('#modelsAddBtn');
  const modalEl = $('#modelModal');

  // System view refs
  const systemViewEl = $('#systemView');
  const systemBtn = $('#systemBtn');
  const systemBackChat = $('#systemBackChat');
  const systemRefresh = $('#systemRefresh');
  const systemPromptText = $('#systemPromptText');
  const systemSaveBtn = $('#systemSaveBtn');
  const systemResetBtn = $('#systemResetBtn');
  const systemSourceBadge = $('#systemSourceBadge');
  const systemSaveState = $('#systemSaveState');
  const modelForm = $('#modelForm');
  const modelFormError = $('#modelFormError');
  const modelModalTitle = $('#modelModalTitle');
  const modelId = $('#modelId');
  const modelName = $('#modelName');
  const modelSlug = $('#modelSlug');
  const modelEndpoint = $('#modelEndpoint');
  const modelModelId = $('#modelModelId');
  const modelCtx = $('#modelCtx');
  const modelApiKey = $('#modelApiKey');
  const modelRole = $('#modelRole');
  const modelTemplate = $('#modelTemplate');
  // Templates tab + editor modal refs
  const modelsTabBtn = $('#modelsTabBtn');
  const templatesTabBtn = $('#templatesTabBtn');
  const templatesListEl = $('#templatesList');
  const templatesAddBtn = $('#templatesAddBtn');
  const templatesRefresh = $('#templatesRefresh');
  const modelsExplainer = $('#modelsExplainer');
  const templatesExplainer = $('#templatesExplainer');
  const templateModalEl = $('#templateModal');
  const templateForm = $('#templateForm');
  const templateFormError = $('#templateFormError');
  const templateModalTitle = $('#templateModalTitle');
  const templateIdEl = $('#templateId');
  const templateName = $('#templateName');
  const templateDesc = $('#templateDesc');
  const templateArgs = $('#templateArgs');
  const templateLockedNote = $('#templateLockedNote');

  // Automations view + editor modal refs
  const automationsViewEl = $('#automationsView');
  const automationsBtn = $('#automationsBtn');
  const automationsListEl = $('#automationsList');
  const autoPauseToggle = $('#autoPauseToggle');
  const autoPauseHint = $('#autoPauseHint');
  const automationsBackChat = $('#automationsBackChat');
  const automationsRefresh = $('#automationsRefresh');
  const automationsAddBtn = $('#automationsAddBtn');
  const autoModalEl = $('#automationModal');
  const autoForm = $('#automationForm');
  const autoFormError = $('#automationFormError');
  const autoModalTitle = $('#automationModalTitle');
  const autoId = $('#automationId');
  const autoName = $('#autoName');
  const autoDesc = $('#autoDesc');
  const autoScheduleType = $('#autoScheduleType');
  const autoIntervalMin = $('#autoIntervalMin');
  const autoCron = $('#autoCron');
  const autoActionType = $('#autoActionType');
  const autoSkill = $('#autoSkill');
  const autoScript = $('#autoScript');
  const autoPrompt = $('#autoPrompt');
  const autoArgs = $('#autoArgs');
  const autoMaxTokens = $('#autoMaxTokens');

  // Library view + preview modal + chat attach refs
  const libraryViewEl = $('#libraryView');
  const libraryBtn = $('#libraryBtn');
  const libraryListEl = $('#libraryList');
  const libraryBackChat = $('#libraryBackChat');
  const libraryRefresh = $('#libraryRefresh');
  const libraryUploadBtn = $('#libraryUploadBtn');
  const libraryFileInput = $('#libraryFileInput');
  const libViewModalEl = $('#libraryViewModal');
  const libViewTitle = $('#libViewTitle');
  const libViewMeta = $('#libViewMeta');
  const libViewBody = $('#libViewBody');
  const libViewDownload = $('#libViewDownload');
  const attachBtn = $('#attachBtn');
  const attachPopover = $('#attachPopover');
  const attachListEl = $('#attachList');
  const attachUploadBtn = $('#attachUploadBtn');
  const attachFileInput = $('#attachFileInput');
  const attachChipsEl = $('#attachChips');

  // Channels view refs
  const channelsViewEl = $('#channelsView');
  const channelsBtn = $('#channelsBtn');
  const channelsListEl = $('#channelsList');
  const channelsBackChat = $('#channelsBackChat');
  const channelsRefresh = $('#channelsRefresh');
  const chanToggle = $('#chanToggle');
  const chanStatusBadge = $('#chanStatusBadge');
  const chanToken = $('#chanToken');
  const chanTokenSave = $('#chanTokenSave');
  const chanIds = $('#chanIds');
  const chanIdsSave = $('#chanIdsSave');
  const chanTest = $('#chanTest');
  const chanTestResult = $('#chanTestResult');
  const chanMeta = $('#chanMeta');

  // Webhooks view refs
  const webhooksViewEl = $('#webhooksView');
  const webhooksBtn = $('#webhooksBtn');
  const webhooksListLoading = $('#webhooksListLoading');
  const webhooksInboundEl = $('#webhooksInboundList');
  const webhooksOutboundEl = $('#webhooksOutboundList');
  const webhooksDeliveriesEl = $('#webhooksDeliveriesList');
  const webhooksDeliveriesFilter = $('#webhooksDeliveriesFilter');
  const webhooksClearDeliveriesBtn = $('#webhooksClearDeliveries');
  const webhooksBackChat = $('#webhooksBackChat');
  const webhooksRefresh = $('#webhooksRefresh');
  const webhooksAddBtn = $('#webhooksAddBtn');
  const webhookModal = $('#webhookModal');
  const webhookForm = $('#webhookForm');
  const webhookModalClose = $('#webhookModalClose');
  const webhookFormCancel = $('#webhookFormCancel');
  const webhookFormError = $('#webhookFormError');
  const webhookIdInput = $('#webhookId');
  const whKindSelect = $('#whKindSelect');
  const whName = $('#whName');
  const whDesc = $('#whDesc');
  const whSlug = $('#whSlug');
  const whPromptTemplate = $('#whPromptTemplate');
  const whSessionTemplate = $('#whSessionTemplate');
  const whMaxTokens = $('#whMaxTokens');
  const whActionType = $('#whActionType');
  const whSkill = $('#whSkill');
  const whScriptPath = $('#whScriptPath');
  const whScriptRunner = $('#whScriptRunner');
  const whScriptTimeoutMs = $('#whScriptTimeoutMs');
  const whScriptsDirHint = $('#whScriptsDirHint');
  const browserViewEl = $('#browserView');
  const browserBtn = $('#browserBtn');
  const browserBackChat = $('#browserBackChat');
  const browserRefresh = $('#browserRefresh');
  const browserUrl = $('#browserUrl');
  const browserGo = $('#browserGo');
  const browserReadBtn = $('#browserReadBtn');
  const browserClickSel = $('#browserClickSel');
  const browserClickBtn = $('#browserClickBtn');
  const browserTypeSel = $('#browserTypeSel');
  const browserTypeText = $('#browserTypeText');
  const browserTypeSubmit = $('#browserTypeSubmit');
  const browserTypeBtn = $('#browserTypeBtn');
  const browserCloseBtn = $('#browserCloseBtn');
  const browserStatus = $('#browserStatus');
  const browserText = $('#browserText');
  const browserLog = $('#browserLog');
  const pluginsViewEl = $('#pluginsView');
  const pluginsBtn = $('#pluginsBtn');
  const pluginsBackChat = $('#pluginsBackChat');
  const pluginsInstallBtn = $('#pluginsInstallBtn');
  const pluginsScaffoldBtn = $('#pluginsScaffoldBtn');
  const pluginsRefresh = $('#pluginsRefresh');
  const pluginsFormArea = $('#pluginsFormArea');
  const pluginsInstallForm = $('#pluginsInstallForm');
  const pluginsInstallSource = $('#pluginsInstallSource');
  const pluginsInstallGo = $('#pluginsInstallGo');
  const pluginsInstallMsg = $('#pluginsInstallMsg');
  const pluginsScaffoldForm = $('#pluginsScaffoldForm');
  const pluginsScaffoldId = $('#pluginsScaffoldId');
  const pluginsScaffoldName = $('#pluginsScaffoldName');
  const pluginsScaffoldUi = $('#pluginsScaffoldUi');
  const pluginsScaffoldGo = $('#pluginsScaffoldGo');
  const pluginsScaffoldMsg = $('#pluginsScaffoldMsg');
  const pluginsListEl = $('#pluginsList');
  const pluginNavItemsEl = $('#pluginNavItems');
  const pluginNavBadgeEl = $('#pluginNavBadge');
  const pluginSettingsModalEl = $('#pluginSettingsModal');
  const pluginSettingsTitleEl = $('#pluginSettingsTitle');
  const pluginSettingsDescEl = $('#pluginSettingsDesc');
  const pluginSettingsFieldsEl = $('#pluginSettingsFields');
  const pluginSettingsIdEl = $('#pluginSettingsId');
  const pluginSettingsErrorEl = $('#pluginSettingsError');
  const pluginSettingsFormEl = $('#pluginSettingsForm');
  const whUrl = $('#whUrl');
  const whEvtCompleted = $('#whEvtCompleted');
  const whEvtError = $('#whEvtError');
  const whEvtPing = $('#whEvtPing');
  const whCreatedSecret = $('#whCreatedSecret');
  const whCreatedSecretCopy = $('#whCreatedSecretCopy');
  const whSecretCreatedBox = $('.wh-secret-created');

  // ------------------------------------------------------------- markdown
  marked.setOptions({
    breaks: true,
    gfm: true,
    highlight(code, lang) {
      if (lang && hljs.getLanguage(lang)) {
        try { return hljs.highlight(code, { language: lang }).value; }
        catch { /* fall through */ }
      }
      return hljs.highlightAuto(code).value;
    },
  });

  // ------------------------------------------------------------- theme
  // localStorage is wrapped in try/catch: in storage-blocked contexts
  // (private mode, sandboxed/proxied origins behind e.g. Cloudflare) a
  // SecurityError must not dead-stop the toggle or boot.
  function applyTheme(dark) {
    document.documentElement.classList.toggle('dark', dark);
    try { document.documentElement.style.colorScheme = dark ? 'dark' : 'light'; } catch (e) {}
    $('#themeIcon').textContent = dark ? '☀️' : '🌙';
    try { localStorage.setItem('plife-theme', dark ? 'dark' : 'light'); } catch (e) {}
  }
  $('#themeToggle').addEventListener('click', () =>
    applyTheme(!document.documentElement.classList.contains('dark'))
  );
  let storedTheme = null;
  try { storedTheme = localStorage.getItem('plife-theme'); } catch (e) {}
  applyTheme(storedTheme !== 'light'); /* default: dark */

  // ------------------------------------------------------------- sidebar
  function openSidebar() {
    $('#sidebar').classList.add('open');
    $('#sidebarBackdrop').classList.add('show');
  }
  function closeSidebar() {
    $('#sidebar').classList.remove('open');
    $('#sidebarBackdrop').classList.remove('show');
  }
  $('#menuBtn').addEventListener('click', openSidebar);
  $('#sidebarBackdrop').addEventListener('click', closeSidebar);

  // ------------------------------------------------------------- accordion
  // Toggle a collapsible section (header + its body share the .open state).
  // Delegated (not bound at init) so dynamically rendered sections — e.g. the
  // Models panel categories — collapse/expand too, matching the sidebar.
  document.addEventListener('click', (e) => {
    const h = e.target.closest('.section-header');
    if (!h) return;
    const open = h.classList.toggle('open');
    const body = h.nextElementSibling;
    if (body) body.classList.toggle('open', open);
    // Models-panel sections: persist the user's choice so the next render
    // (refresh, activate, role change…) doesn't reset it. Sidebar sections
    // have no .model-section ancestor and stay stateless.
    const sec = h.closest('.model-section');
    const cat = sec && /(?:^|\s)cat-([a-z]+)/.exec(sec.className);
    if (cat && state.modelsSections) state.modelsSections[cat[1]] = open;
    // Sidebar Tools section: persist collapse state so the whole workspace
    // arrangement survives reloads ('1' collapsed / '0' expanded).
    if (h.dataset.section === 'tools') {
      state.toolsCollapsed = !open;
      try { localStorage.setItem('pagent.toolsCollapsed', state.toolsCollapsed ? '1' : '0'); } catch {}
    }
    // Sidebar Plugins sub-nav: same persistence contract, own key.
    if (h.dataset.section === 'plugin-nav') {
      state.pluginNavCollapsed = !open;
      try { localStorage.setItem('pagent.pluginNavCollapsed', state.pluginNavCollapsed ? '1' : '0'); } catch {}
    }
  });

  // ------------------------------------------------------------- view switching
  const PANELS = {
    chat: chatPaneEl,
    files: fileExplorerViewEl,
    skills: skillsViewEl,
    memory: memoryViewEl,
    models: modelsViewEl,
    library: libraryViewEl,
    automations: automationsViewEl,
    channels: channelsViewEl,
    webhooks: webhooksViewEl,
    browser: browserViewEl,
    system: systemViewEl,
    plugins: pluginsViewEl,
  };
  const SUBTITLES = {
    chat: 'Local AI Agent',
    files: 'File Explorer',
    skills: 'Skills',
    memory: 'Memory',
    models: 'Models',
    library: 'Library',
    automations: 'Automations',
    channels: 'Channels',
    webhooks: 'Webhooks',
    browser: 'Browser',
    system: 'System',
    plugins: 'Plugin Manager',
  };
  const NAV_BTNS = {
    chat: null,
    files: fileExplorerBtn,
    skills: skillsBtn,
    memory: memoryBtn,
    models: modelsBtn,
    library: libraryBtn,
    automations: automationsBtn,
    channels: channelsBtn,
    webhooks: webhooksBtn,
    browser: browserBtn,
    system: systemBtn,
    plugins: pluginsBtn,
  };

  function showView(name) {
    if (state.split) {
      // Split workspace: the chat pane stays put; selecting a tool just
      // swaps the tool pane's content ('chat' is already visible).
      if (name !== 'chat' && isToolView(name)) openSplitTool(name);
      return;
    }
    state.view = name;
    chatPaneEl.classList.toggle('hidden', name !== 'chat');
    toolPaneEl.classList.toggle('hidden', name === 'chat');
    splitDividerEl.classList.add('hidden');
    splitToolHeaderEl.classList.add('hidden');
    splitRootEl.classList.remove('split-active', 'split-swapped');
    for (const [k, el] of Object.entries(PANELS)) el.classList.toggle('hidden', k !== name);
    $('#headerSub').textContent = SUBTITLES[name];
    for (const b of Object.values(NAV_BTNS)) if (b) b.classList.remove('active');
    if (NAV_BTNS[name]) NAV_BTNS[name].classList.add('active');
    closePopovers();
    loadForView(name);
  }

  // ------------------------------------------------- split workspace mode
  // Chat pane left, one tool view right, resizable divider between. All
  // tool views keep their own state, so opening/working on a tool never
  // touches the chat conversation (and vice versa). The tool views are
  // the SAME panels as single-pane mode — nothing is duplicated.
  const SPLIT_TOOLS = ['files', 'skills', 'memory', 'models', 'library', 'automations', 'channels', 'webhooks', 'browser', 'system', 'plugins'];
  const SPLIT_MIN_CHAT = 300; // px — never drag the chat pane narrower
  const SPLIT_MIN_TOOL = 300; // px — tool pane min-width (styles.css)
  const SPLIT_DIVIDER_W = 8;  // px — #splitDivider width (styles.css)

  function isToolView(name) {
    return SPLIT_TOOLS.includes(name);
  }

  function loadForView(name) {
    if (name === 'files') loadFsDir(state.fsDir);
    else if (name === 'skills') loadSkills();
    else if (name === 'memory') loadMemory();
    else if (name === 'models') loadModels();
    else if (name === 'library') loadLibrary();
    else if (name === 'automations') loadAutomations();
    else if (name === 'channels') loadChannels();
    else if (name === 'webhooks') loadWebhooks();
    else if (name === 'browser') loadBrowser();
    else if (name === 'system') loadSystemPrompt();
    else if (name === 'plugins') loadPlugins();
    else if (name.startsWith('plugin:')) loadPluginDashboard(name.slice('plugin:'.length));
  }

  // Restore the last dragged chat width (clamped to the viewport) or fall
  // back to the stylesheet default (--split-chat-w: 55%).
  function applySplitWidth() {
    if (!state.split) return;
    const w = state.splitChatPx;
    if (!w) { splitRootEl.style.removeProperty('--split-chat-w'); return; }
    const avail = Math.max(0, splitRootEl.clientWidth - SPLIT_MIN_TOOL - SPLIT_DIVIDER_W);
    splitRootEl.style.setProperty('--split-chat-w', Math.max(SPLIT_MIN_CHAT, Math.min(w, avail)) + 'px');
  }

  function updateSplitUI() {
    const tool = state.splitTool || 'files';
    state.view = 'chat'; // the left pane IS the chat context
    chatPaneEl.classList.remove('hidden');
    toolPaneEl.classList.remove('hidden');
    splitDividerEl.classList.remove('hidden');
    splitToolHeaderEl.classList.remove('hidden');
    splitRootEl.classList.add('split-active');
    splitRootEl.classList.toggle('split-swapped', !!state.splitSwapped);
    splitToolNameEl.textContent = SUBTITLES[tool];
    splitToolSwitcherEl.value = tool;
    for (const [k, el] of Object.entries(PANELS)) {
      if (k === 'chat') continue; // chat pane is always visible in split mode
      el.classList.toggle('hidden', k !== tool);
    }
    $('#headerSub').textContent = `${SUBTITLES.chat} · ${SUBTITLES[tool]}`;
    for (const b of Object.values(NAV_BTNS)) if (b) b.classList.remove('active');
    if (NAV_BTNS[tool]) NAV_BTNS[tool].classList.add('active');
    splitToggleBtnEl.classList.add('active');
    splitToggleBtnEl.title = 'Split view — click to return to a single pane';
    applySplitWidth();
  }

  function openSplitTool(name) {
    state.splitTool = name;
    try { localStorage.setItem('pagent.splitTool', name); } catch {}
    updateSplitUI();
    closePopovers();
    loadForView(name);
  }

  function enterSplit() {
    if (state.split) return;
    state.preSplitView = state.view; // restore this view when the split closes
    state.split = true;
    // Adopt the tool that is currently open in the main workspace (e.g. a
    // plugin dashboard) so entering split from a tool keeps showing it in
    // the right pane; only fall back to 'files' when chat is the view.
    if (!isToolView(state.splitTool)) {
      state.splitTool = isToolView(state.view) ? state.view : 'files';
    }
    try { localStorage.setItem('pagent.splitOpen', '1'); } catch {}
    updateSplitUI();
    closePopovers();
    loadForView(state.splitTool);
  }

  function exitSplit() {
    if (!state.split) return;
    const back = isToolView(state.preSplitView) ? state.preSplitView : 'chat';
    state.split = false;
    state.preSplitView = null;
    try { localStorage.setItem('pagent.splitOpen', '0'); } catch {}
    splitRootEl.classList.remove('split-active', 'split-swapped');
    splitToggleBtnEl.classList.remove('active');
    splitToggleBtnEl.title = 'Split view — chat and a tool side by side';
    showView(back);
  }

  // Boot-time replay of the persisted workspace arrangement (called from
  // init()). Non-destructive: with no stored value the HTML defaults stand,
  // and garbage values fall back to them too — only explicit stored values
  // win, so an expanding/collapsing mount never resets the user's state.
  function restoreWorkspaceState() {
    let raw;
    try { raw = localStorage.getItem('pagent.toolsCollapsed'); } catch { raw = null; }
    if (raw === '1' || raw === '0') {
      const header = $('[data-section="tools"]');
      const body = header && header.nextElementSibling;
      const open = raw === '0';
      if (header) header.classList.toggle('open', open);
      if (body) body.classList.toggle('open', open);
    }
    if (!state.splitOpen || state.split) return;
    if (!isToolView(state.splitTool)) state.splitTool = 'files';
    enterSplit(); // replays splitChatPx / splitSwapped via updateSplitUI
  }

  // Split controls: toggle button (header), close / swap (pane header),
  // quick switcher (select), and the divider drag (pointer events).
  splitToggleBtnEl.addEventListener('click', () => (state.split ? exitSplit() : enterSplit()));
  splitCloseBtnEl.addEventListener('click', exitSplit);
  splitSwapBtnEl.addEventListener('click', () => {
    state.splitSwapped = !state.splitSwapped;
    try { localStorage.setItem('pagent.splitSwapped', state.splitSwapped ? '1' : '0'); } catch {}
    splitRootEl.classList.toggle('split-swapped', state.splitSwapped);
  });
  splitToolSwitcherEl.addEventListener('change', () => openSplitTool(splitToolSwitcherEl.value));

  let splitDragging = false;
  splitDividerEl.addEventListener('pointerdown', (e) => {
    if (!state.split) return;
    splitDragging = true;
    splitRootEl.classList.add('resizing');
    document.body.classList.add('split-dragging');
    try { splitDividerEl.setPointerCapture(e.pointerId); } catch {}
    e.preventDefault();
  });
  splitDividerEl.addEventListener('pointermove', (e) => {
    if (!splitDragging) return;
    const rect = splitRootEl.getBoundingClientRect();
    let w = e.clientX - rect.left;
    if (state.splitSwapped) w = rect.width - w; // chat pane sits on the right
    const avail = Math.max(0, rect.width - SPLIT_MIN_TOOL - SPLIT_DIVIDER_W);
    state.splitChatPx = Math.max(SPLIT_MIN_CHAT, Math.min(w, avail));
    splitRootEl.style.setProperty('--split-chat-w', state.splitChatPx + 'px');
  });
  const endSplitDrag = (e) => {
    if (!splitDragging) return;
    splitDragging = false;
    splitRootEl.classList.remove('resizing');
    document.body.classList.remove('split-dragging');
    try { splitDividerEl.releasePointerCapture(e.pointerId); } catch {}
    if (state.splitChatPx) {
      try { localStorage.setItem('pagent.splitChatPx', String(state.splitChatPx)); } catch {}
    }
  };
  splitDividerEl.addEventListener('pointerup', endSplitDrag);
  splitDividerEl.addEventListener('pointercancel', endSplitDrag);
  window.addEventListener('resize', () => { if (state.split) applySplitWidth(); });

  // ------------------------------------------------------------- skills view
  async function loadSkills() {
    skillsListEl.innerHTML = '<div class="fe-muted">Loading skills…</div>';
    let data;
    try {
      const res = await fetch('/api/skills');
      data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not load skills');
    } catch (err) {
      skillsListEl.innerHTML = `<div class="fe-muted fs-error">⚠️ ${escapeHtml(err.message)}</div>`;
      return;
    }
    renderSkills(data.skills);
    // Keep the slash-picker cache in sync with the Skills view (same data).
    refreshPickerSkills(data.skills);
  }

  const TRASH_ICON = `<svg class="ic" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24">
      <path stroke-linecap="round" stroke-linejoin="round"
        d="M19 7l-.9 12.1A2 2 0 0 1 16.1 21H7.9a2 2 0 0 1-2-1.9L5 7M10 11v6M14 11v6M6 7V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v2M4 7h16" />
    </svg>`;

  function renderSkills(skills) {
    skillsListEl.innerHTML = '';
    if (!skills.length) {
      skillsListEl.innerHTML = '<div class="fe-muted">No skills installed yet.</div>';
      return;
    }
    for (const s of skills) {
      const card = document.createElement('div');
      card.className = 'skill-card';
      card.setAttribute('data-skill', s.name);
      card.innerHTML = `
        <div class="skill-row">
          <span class="skill-icon">⚡</span>
          <div class="skill-main">
            <div class="skill-name">${escapeHtml(s.name)}</div>
            <div class="skill-desc">${escapeHtml(s.description || 'No description')}</div>
            <div class="skill-meta">
              <span class="skill-badge ${s.enabled ? 'on' : 'off'}">${s.enabled ? 'active' : 'disabled'}</span>
              <span class="skill-ver">v${escapeHtml(s.version || '1.0.0')}</span>
              <span class="skill-files">${Number(s.files) || 0} file${Number(s.files) === 1 ? '' : 's'}</span>
            </div>
          </div>
          <div class="skill-actions">
            <button class="skill-del" data-del="${escapeHtml(s.name)}" title="Delete ${escapeHtml(s.name)}">
              ${TRASH_ICON}
            </button>
            <label class="switch" title="${s.enabled ? 'Disable' : 'Enable'} ${escapeHtml(s.name)}">
              <input type="checkbox" data-skill-toggle="${escapeHtml(s.name)}" ${s.enabled ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>
        </div>
        <div class="skill-confirm hidden">
          <span>Remove <strong>${escapeHtml(s.name)}</strong> and its files permanently?</span>
          <div class="skill-confirm-actions">
            <button class="skill-danger" data-confirm-del="${escapeHtml(s.name)}">Delete</button>
            <button class="skill-cancel" data-cancel-del>Cancel</button>
          </div>
        </div>`;

      const toggle = card.querySelector('input[data-skill-toggle]');
      toggle.addEventListener('change', () => setSkillEnabled(s.name, toggle.checked, card));

      // Inline delete confirmation (two-step, matching the session-list pattern).
      const delBtn = card.querySelector('.skill-del');
      const confirmEl = card.querySelector('.skill-confirm');
      delBtn.addEventListener('click', () => {
        const show = confirmEl.classList.contains('hidden');
        confirmEl.classList.toggle('hidden', !show);
        delBtn.classList.toggle('danger', show);
      });
      card.querySelector('[data-cancel-del]').addEventListener('click', () => {
        confirmEl.classList.add('hidden');
        delBtn.classList.remove('danger');
      });
      card.querySelector('[data-confirm-del]').addEventListener('click', () => deleteSkill(s.name, card));

      skillsListEl.appendChild(card);
    }
  }

  // Permanently delete a skill; removes the card on success, restores + toasts on failure.
  async function deleteSkill(name, card) {
    card.classList.add('deleting');
    try {
      const res = await fetch(`/api/skills/${encodeURIComponent(name)}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not delete skill');
      card.remove();
    } catch (err) {
      card.classList.remove('deleting');
      const confirmEl = card.querySelector('.skill-confirm');
      if (confirmEl) confirmEl.classList.add('hidden');
      const delBtn = card.querySelector('.skill-del');
      if (delBtn) delBtn.classList.remove('danger');
      skillToast(err.message);
    }
  }

  async function setSkillEnabled(name, enabled, card) {
    try {
      const res = await fetch(`/api/skills/${encodeURIComponent(name)}/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not update skill');
    } catch (err) {
      const input = card.querySelector('input[data-skill-toggle]');
      input.checked = !enabled; // revert optimistic toggle
      const badge = card.querySelector('.skill-badge');
      if (badge) { badge.textContent = input.checked ? 'active' : 'disabled'; badge.className = 'skill-badge ' + (input.checked ? 'on' : 'off'); }
      skillToast(err.message);
      return;
    }
    const badge = card.querySelector('.skill-badge');
    if (badge) { badge.textContent = enabled ? 'active' : 'disabled'; badge.className = 'skill-badge ' + (enabled ? 'on' : 'off'); }
    const input = card.querySelector('input[data-skill-toggle]');
    if (input) input.title = '';
  }

  // Small transient toast for skill action errors.
  function skillToast(msg) {
    let toast = document.getElementById('skillToast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'skillToast';
      toast.className = 'skill-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = '⚠️ ' + msg;
    toast.classList.add('show');
    clearTimeout(skillToast._t);
    skillToast._t = setTimeout(() => toast.classList.remove('show'), 3200);
  }

  skillsBtn.addEventListener('click', () => { showView('skills'); closeSidebar(); });
  memoryBtn.addEventListener('click', () => { showView('memory'); closeSidebar(); });
  skillsBackChat.addEventListener('click', () => showView('chat'));
  $('#memoryBackChat').addEventListener('click', () => showView('chat'));
  memoryRefresh.addEventListener('click', () => loadMemory());
  skillsRefresh.addEventListener('click', () => loadSkills());

  // ------------------------------------------------------------- memory view
  // Two-tier memory: (1) GLOBAL semantic facts (embedded, top-k retrieved
  // per turn) and (2) the workspace MEMORY.md (injected into every turn).
  // REST-backed: GET/POST/DELETE /api/memory + GET/PUT/DELETE
  // /api/memory/workspace — same layer the agent tools and prompt
  // injection use, so the UI can never disagree with the model.

  let memSearchTimer = null;
  let memSearchQuery = '';

  async function loadMemory() {
    // Global facts (+ semantic search) and the workspace file in parallel.
    try {
      const [factsRes, wsRes] = await Promise.all([
        fetch(memSearchQuery.trim() ? `/api/memory?q=${encodeURIComponent(memSearchQuery.trim())}` : '/api/memory'),
        fetch('/api/memory/workspace'),
      ]);
      const data = await factsRes.json();
      if (!factsRes.ok || !data.ok) throw new Error(data.error || 'Could not load memory');
      const ws = await wsRes.json();
      if (!wsRes.ok || !ws.ok) throw new Error(ws.error || 'Could not load workspace memory');
      renderMemFacts(data.facts, data.count);
      renderMemWorkspace(ws);
    } catch (err) {
      memFactsList.innerHTML = `<div class="fe-muted fs-error">⚠️ ${escapeHtml(err.message)}</div>`;
      memWsStatus.textContent = '';
      memWsEditor.value = '';
      memWsEditor.disabled = true;
    }
  }

  function renderMemFacts(facts, count) {
    memCount.textContent = `${count} fact${count === 1 ? '' : 's'}`;
    memSearchClear.classList.toggle('hidden', !memSearchQuery.trim());
    if (!facts || !facts.length) {
      memFactsList.innerHTML = memSearchQuery.trim()
        ? '<div class="fe-muted">No matching facts.</div>'
        : '<div class="fe-muted">No global facts yet — add one below or ask the agent to remember something.</div>';
      return;
    }
    memFactsList.innerHTML = '';
    for (const f of facts) {
      const row = document.createElement('div');
      row.className = 'memory-fact-row';
      row.setAttribute('data-mem-id', f.id);
      row.innerHTML =
        `<span class="memory-cat">${escapeHtml(f.category || 'general')}</span>` +
        `<span class="memory-fact-text">${escapeHtml(f.fact)}</span>` +
        `<button class="memory-del" data-mem-del="${escapeHtml(f.id)}" title="Delete fact">${TRASH_ICON}</button>`;
      memFactsList.appendChild(row);
    }
  }

  function renderMemWorkspace(ws) {
    memWsEditor.disabled = false;
    memWsEditor.value = ws.content || '';
    if (ws.exists) {
      memWsStatus.textContent = `${ws.truncated ? '⚠ truncated ' : ''}MEMORY.md · ${ws.bytes} bytes` +
        (ws.truncated ? ' — injected into every prompt, keep it under the cap' : ' — injected into every turn');
    } else {
      memWsStatus.textContent = 'no MEMORY.md yet — created on first save';
    }
  }

  function memFlash(msg, err) {
    memWsFlash.textContent = msg;
    memWsFlash.classList.remove('hidden', 'fs-error');
    if (err) memWsFlash.classList.add('fs-error');
    clearTimeout(memFlash._t);
    memFlash._t = setTimeout(() => memWsFlash.classList.add('hidden'), 2600);
  }

  async function addMemFact() {
    const fact = memAddFact.value.trim();
    if (!fact) { memAddFact.focus(); return; }
    memAddBtn.disabled = true;
    try {
      const res = await fetch('/api/memory', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fact, category: memAddCategory.value.trim() }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not add fact');
      memAddFact.value = '';
      memAddCategory.value = '';
      if (memSearchQuery.trim()) { memSearchQuery = ''; memSearchInput.value = ''; }
      await loadMemory();
    } catch (err) {
      memCount.textContent = `⚠ ${escapeHtml(err.message)}`;
    } finally {
      memAddBtn.disabled = false;
    }
  }

  memAddBtn.addEventListener('click', addMemFact);
  memAddFact.addEventListener('keydown', (e) => { if (e.key === 'Enter') addMemFact(); });
  memSearchInput.addEventListener('input', () => {
    clearTimeout(memSearchTimer);
    memSearchTimer = setTimeout(() => {
      memSearchQuery = memSearchInput.value.trim();
      loadMemory();
    }, 300);
  });
  memSearchClear.addEventListener('click', () => {
    memSearchQuery = '';
    memSearchInput.value = '';
    loadMemory();
  });
  memFactsList.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-mem-del]');
    if (!btn) return;
    const id = btn.getAttribute('data-mem-del');
    try {
      const res = await fetch(`/api/memory/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not delete fact');
      await loadMemory();
    } catch (err) {
      memCount.textContent = `⚠ ${escapeHtml(err.message)}`;
    }
  });

  async function saveMemWorkspace() {
    memWsSave.disabled = true;
    try {
      const res = await fetch('/api/memory/workspace', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: memWsEditor.value }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not save MEMORY.md');
      memFlash(`✓ Saved (${data.bytes} bytes) — active on the next turn.`);
      await loadMemory();
    } catch (err) {
      memFlash(err.message, true);
    } finally {
      memWsSave.disabled = false;
    }
  }

  async function clearMemWorkspace() {
    if (!window.confirm('Delete MEMORY.md? Workspace memory will no longer be injected.')) return;
    try {
      const res = await fetch('/api/memory/workspace', { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not clear MEMORY.md');
      memWsEditor.value = '';
      memFlash('✓ MEMORY.md removed.');
      await loadMemory();
    } catch (err) {
      memFlash(err.message, true);
    }
  }

  memWsSave.addEventListener('click', saveMemWorkspace);
  memWsClear.addEventListener('click', clearMemWorkspace);
  memWsEditor.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); saveMemWorkspace(); }
  });

  // ------------------------------------------------------------- models view
  const MODEL_ICON = `<svg class="fs-ic" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24">
      <rect x="5" y="8" width="14" height="8" rx="1.5" />
      <path stroke-linecap="round" d="M9 8V6.5a3 3 0 0 1 6 0V8M9 12h.01M15 12h.01M9 16v1M15 16v1" /></svg>`;

  const STATUS_LABEL = { online: 'online', offline: 'offline', unreachable: 'unreachable', timeout: 'timeout', conflict: 'port busy' };

  async function loadModels() {
    modelsListEl.innerHTML = '<div class="fe-muted">Loading models…</div>';
    let data;
    try {
      const res = await fetch('/api/models');
      data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not load models');
    } catch (err) {
      modelsListEl.innerHTML = `<div class="fe-muted fs-error">⚠️ ${escapeHtml(err.message)}</div>`;
      return;
    }
    renderModels(data.models, data.cascade);
    applyAdvancedAdaptive(data.models);
  }

  function modelStatus(status) {
    const label = STATUS_LABEL[status] || 'unknown';
    return `<span class="model-status ${escapeHtml(status)}"><span class="dot"></span>${label}</span>`;
  }

  const MODEL_SECTIONS = [
    {
      key: 'cloud',
      title: 'Cloud / Online APIs',
      icon: '☁️',
      hint: 'Remote OpenAI-compatible providers — OpenRouter and other hosted APIs with a key.',
    },
    {
      key: 'local',
      title: 'Local Models',
      icon: '🖥️',
      hint: 'Standalone llama.cpp servers running on this machine.',
    },
    {
      key: 'cascade',
      title: 'Two-Stage Cascading (Hybrid)',
      icon: '🔀',
      hint: 'Hybrid: a fast 1.5B router (intent + tool calls) feeding a heavy 7B primary (final answers).',
    },
  ];

  /**
   * First-render accordion defaults: only the section that is IN USE expands —
   * the one holding the active model, plus the cascade section when any
   * router/primary role is configured. Everything else starts collapsed.
   * Called once; from then on state.modelsSections mirrors the user's manual
   * toggles (see the delegated .section-header handler).
   */
  function defaultModelsSections(models) {
    const open = new Set();
    for (const m of models || []) {
      if (!m) continue;
      if (m.active) open.add(m.category);
      if (m.role === 'router' || m.role === 'primary') open.add('cascade');
    }
    return {
      cloud: open.has('cloud'),
      local: open.has('local'),
      cascade: open.has('cascade'),
    };
  }

  /** Render the Models panel as collapsible, labeled category sections. */
  function renderModels(models, cascadeInfo) {
    modelsListEl.innerHTML = '';
    if (!state.modelsSections) state.modelsSections = defaultModelsSections(models);
    if (!models.length) {
      modelsListEl.innerHTML = '<div class="fe-muted">No models configured yet. Click "Add model" to create one.</div>';
      return;
    }
    for (const s of MODEL_SECTIONS) {
      const list = models.filter((m) => m.category === s.key);
      // Collapsed-without-clutter: Cloud/Local hide when empty; the cascade
      // section always renders — it is the headline feature and shows an
      // empty-state hint instead of disappearing.
      if (s.key !== 'cascade' && !list.length) continue;

      const open = state.modelsSections[s.key] !== false;
      const section = document.createElement('div');
      section.className = 'model-section cat-' + s.key;
      const header = document.createElement('button');
      header.className = 'section-header model-section-header' + (open ? ' open' : '');
      header.title = 'Toggle ' + s.title;
      header.innerHTML =
        `<svg class="chev" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">` +
        `<path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7" /></svg>` +
        `<span class="ms-icon">${s.icon}</span>` +
        `<span class="ms-title">${s.title}</span>` +
        (s.key === 'cascade'
          ? `<span class="ms-badge ${cascadeInfo && cascadeInfo.enabled ? 'on' : 'off'}">` +
            `${cascadeInfo && cascadeInfo.enabled ? 'cascade enabled' : 'cascade disabled'}</span>`
          : '') +
        `<span class="ms-count">${list.length} model${list.length === 1 ? '' : 's'}</span>`;
      const body = document.createElement('div');
      body.className = 'section-body' + (open ? ' open' : '');
      const inner = document.createElement('div');
      inner.className = 'section-body-inner';
      if (s.key === 'cascade') {
        // Pass the FULL registry (not just cascade-section members) so the
        // role dropdowns can offer every registered model as a candidate.
        const summary = cascadeCard(cascadeInfo, models);
        if (summary) inner.appendChild(summary);
      }
      if (!list.length) {
        const empty = document.createElement('div');
        empty.className = 'fe-muted model-section-empty';
        empty.innerHTML = escapeHtml(s.hint);
        inner.appendChild(empty);
      }
      list.forEach((m) => inner.appendChild(modelCard(m)));
      body.appendChild(inner);
      section.appendChild(header);
      section.appendChild(body);
      modelsListEl.appendChild(section);
    }
  }

  /** Load/Eject a local model's llama-server via its systemd unit. The
   *  fetch resolves only when the endpoint answered /health (load) or the
   *  unit stopped (eject) — the button text doubles as the spinner. */
  async function lifecycleAction(id, action, btn) {
    btn.disabled = true;
    btn.textContent = action === 'load' ? 'Loading…' : 'Ejecting…';
    try {
      const res = await fetch(`/api/models/${encodeURIComponent(id)}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `${action} failed`);
      modelToast(action === 'load' ? `Loaded ${id} — ${data.unit || 'unit'} online` : `Ejected ${id} — memory freed`);
    } catch (err) {
      modelToast(err.message);
    }
    loadModels();
  }

  // ------------------------------------------------------------- system view
  function applySystemState(data) {
    // data: { prompt, source, overridden }; fills textarea + badge.
    systemPromptText.value = data.prompt;
    systemSourceBadge.classList.toggle('hidden', !data.overridden);
    systemSaveState.textContent = data.overridden
      ? `Custom prompt active (saved ${new Date().toLocaleTimeString()})`
      : 'Showing the built-in template — unsaved edits have not been applied yet';
  }

  async function loadSystemPrompt() {
    systemSaveState.textContent = 'Loading…';
    let data;
    try {
      const res = await fetch('/api/system/prompt');
      data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not load system prompt');
      applySystemState(data);
    } catch (err) {
      systemSaveState.textContent = '';
      modelToast(err.message);
      systemPromptText.value = '';
    }
  }

  async function saveSystemPrompt() {
    const prompt = systemPromptText.value;
    if (!prompt.trim()) {
      modelToast('System prompt must not be empty');
      return;
    }
    systemSaveBtn.disabled = true;
    try {
      const res = await fetch('/api/system/prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not save system prompt');
      applySystemState(data);
      modelToast('System prompt saved — applies from the next chat turn');
    } catch (err) {
      modelToast(err.message);
    } finally {
      systemSaveBtn.disabled = false;
    }
  }

  async function resetSystemPrompt() {
    if (!confirm('Reset the system prompt to the built-in template? Your custom prompt will be deleted.')) return;
    systemResetBtn.disabled = true;
    try {
      const res = await fetch('/api/system/prompt', { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not reset system prompt');
      applySystemState(data);
      modelToast('System prompt reset to the built-in template');
    } catch (err) {
      modelToast(err.message);
    } finally {
      systemResetBtn.disabled = false;
    }
  }

  systemBackChat.addEventListener('click', () => showView('chat'));
  systemRefresh.addEventListener('click', loadSystemPrompt);
  systemSaveBtn.addEventListener('click', saveSystemPrompt);
  systemResetBtn.addEventListener('click', resetSystemPrompt);

  /** One model card; renders identically in every category section. */
  function modelCard(m) {
    const card = document.createElement('div');
    card.className = 'model-card' + (m.active ? ' active-model' : '');
    card.setAttribute('data-model', m.id);
    const roleChip = m.role
      ? `<span class="model-role-chip ${escapeHtml(m.role)}" title="` +
        `${m.role === 'router' ? 'Router — fast stage-1: intent + tool calls' : 'Primary — heavy stage-2: final answers'}">` +
        `${escapeHtml(m.role)}</span>`
      : '';
    card.innerHTML = `
        <div class="model-card-row">
          <span class="model-ic">${MODEL_ICON}</span>
          <div class="model-main">
            <div class="model-name">
              ${escapeHtml(m.name)}
              ${m.active ? '<span class="model-active-tag">active</span>' : ''}
              ${roleChip}
            </div>
            <div class="model-desc">${escapeHtml(m.model)}</div>
            <div class="model-grid">
              <div class="model-cell">
                <span class="model-cell-label">endpoint</span>
                <span class="model-cell-value model-endpoint" title="${escapeHtml(m.endpoint)}">${escapeHtml(m.endpoint)}</span>
              </div>
              <div class="model-cell">
                <span class="model-cell-label">context</span>
                <span class="model-cell-value">${Number(m.contextLength) || 0} tokens</span>
              </div>
              <div class="model-cell">
                <span class="model-cell-label">provider</span>
                <span class="model-cell-value">${escapeHtml(m.provider || 'local')}</span>
              </div>
              <div class="model-cell">
                <span class="model-cell-label">status</span>
                <span class="model-cell-value">${modelStatus(m.status)}</span>
              </div>
            </div>
          </div>
        </div>
        <div class="model-actions">
          <button class="model-set-active ${m.active ? 'active' : ''}" data-set="${escapeHtml(m.id)}" ${m.active ? 'disabled' : ''}
            title="${m.active ? 'This is the active model' : 'Use this model for the next message'}">
            ${m.active ? 'Active' : 'Set active'}
          </button>
          ${m.category === 'cloud' ? '' : `
          <button class="model-load" data-load="${escapeHtml(m.id)}" ${m.status === 'online' ? 'hidden' : ''}
            title="Start llama-server for this model (unit llama-${escapeHtml(m.id)}.service) and wait for /health">Load</button>
          <button class="model-eject" data-eject="${escapeHtml(m.id)}" ${m.status === 'online' ? '' : 'hidden'}
            title="Stop this model's llama-server and free its memory immediately">Eject</button>`}
          <div class="model-edit-del">
            <button class="model-edit" data-edit="${escapeHtml(m.id)}" title="Edit ${escapeHtml(m.name)}">Edit</button>
            ${m.active ? '' : `<button class="model-del" data-del="${escapeHtml(m.id)}" title="Delete ${escapeHtml(m.name)}">Delete</button>`}
          </div>
        </div>`;
    card.querySelector('[data-set]').addEventListener('click', () => setActiveModel(m.id, card));
    card.querySelector('[data-edit]').addEventListener('click', () => openModelModal(m.id));
    const loadBtn = card.querySelector('[data-load]');
    if (loadBtn) loadBtn.addEventListener('click', () => lifecycleAction(m.id, 'load', loadBtn));
    const ejectBtn = card.querySelector('[data-eject]');
    if (ejectBtn) ejectBtn.addEventListener('click', () => lifecycleAction(m.id, 'eject', ejectBtn));
    const del = card.querySelector('[data-del]');
    if (del) del.addEventListener('click', () => deleteModel(m.id));
    return card;
  }

  /** Router → primary flow card at the top of the cascade section. */
  // Shared by cascadeCard and cascadeRoleSelect (endpoint → ':port').
  function portOf(model) {
    try { return ':' + (new URL(model.endpoint).port || ''); } catch { return ''; }
  }

  function cascadeCard(cascadeInfo, allModels) {
    const info = cascadeInfo || {};
    const r = info.router;
    const p = info.primary;
    let hint;
    if (info.enabled) {
      hint =
        `Stage 1 <strong>${escapeHtml(r.name)}</strong>${r.endpoint ? ' (' + escapeHtml(r.endpoint) + ')' : ''} picks intent and emits tool calls; simple chat is answered directly. ` +
        `Everything else escalates to stage 2 <strong>${escapeHtml(p.name)}</strong>${p.endpoint ? ' (' + escapeHtml(p.endpoint) + ')' : ''}. Escalation mode: ${escapeHtml(info.escalate || 'marker')}.`;
    } else if (r || p) {
      hint = 'Cascade is <strong>off</strong>: the router must be a local (127.0.0.1) llama.cpp endpoint and must differ from the primary. Pick the pair below, then start the servers.';
    } else {
      hint = 'No cascade configured yet. Pick the <strong>Router</strong> and <strong>Primary</strong> models below — the pair activates as soon as both are set, then start the servers.';
    }
    const card = document.createElement('div');
    card.className = 'cascade-card';
    card.innerHTML = `
        <div class="cascade-flow">
          <span class="cascade-node node-router">⚡ Router</span>
          <span class="cascade-arrow">→</span>
          <span class="cascade-node node-primary">🧠 Primary</span>
          <span class="ms-badge ${info.enabled ? 'on' : 'off'}">${info.enabled ? 'ON' : 'OFF'}</span>
        </div>
        <div class="cascade-selects">
          ${cascadeRoleSelect('router', r, allModels, p)}
          <span class="cascade-arrow">→</span>
          ${cascadeRoleSelect('primary', p, allModels, r)}
        </div>
        <div class="cascade-hint">${hint}</div>
        <div class="cascade-actions">
          <button class="cascade-start" ${info.enabled ? '' : 'disabled'}
            title="${info.enabled ? 'Start llama-router.service + llama-primary.service' : 'Assign both roles first'}">▶ Start cascade servers</button>
          <button class="cascade-stop"
            title="Stop llama-router.service + llama-primary.service and free their memory">⏹ Stop / Eject cascade servers</button>
          <span class="cascade-notes">units: llama-router.service / llama-primary.service</span>
        </div>`;
    const start = card.querySelector('.cascade-start');
    start.addEventListener('click', async () => {
      start.disabled = true;
      start.textContent = 'Starting…';
      try {
        const res = await fetch('/api/models/launch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || 'cascade launch failed');
        const results = Array.isArray(data.results) ? data.results : [];
        const okN = results.filter((x) => x && x.ok).length;
        modelToast(okN ? `Started ${okN}/${results.length} cascade servers` : 'Cascade servers were already running');
      } catch (err) {
        modelToast(err.message);
      }
      loadModels();
    });
    const stopBtn = card.querySelector('.cascade-stop');
    stopBtn.addEventListener('click', async () => {
      stopBtn.disabled = true;
      stopBtn.textContent = 'Stopping…';
      try {
        const res = await fetch('/api/models/cascade/stop', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || 'cascade stop failed');
        const results = Array.isArray(data.results) ? data.results : [];
        const stopped = results.filter((x) => x && x.ok && !x.skipped).length;
        const skipped = results.filter((x) => x && x.skipped).length;
        if (stopped) modelToast(`Stopped ${stopped}/${results.length} cascade server${stopped > 1 ? 's' : ''} — memory freed`);
        else if (skipped) modelToast('No cascade units installed — nothing to stop');
        else modelToast('Cascade servers were not running');
      } catch (err) {
        modelToast(err.message);
      }
      stopBtn.disabled = false;
      stopBtn.textContent = '⏹ Stop / Eject cascade servers';
      loadModels();
    });
    const routerSel = card.querySelector('[data-role="router"]');
    const primarySel = card.querySelector('[data-role="primary"]');
    let busy = false;
    // One atomic call carrying BOTH picks: the backend clears every role and
    // stamps the pair, so a change to either dropdown reconfigures the whole
    // cascade. The selects stay disabled until the round-trip and re-render.
    async function applyRoles() {
      if (busy) return;
      busy = true;
      routerSel.disabled = true;
      primarySel.disabled = true;
      try {
        const res = await fetch('/api/models/cascade/roles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ routerId: routerSel.value, primaryId: primarySel.value }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || 'Could not update cascade roles');
        const rn = data.router ? data.router.name : 'no router';
        const pn = data.primary ? data.primary.name : 'no primary';
        modelToast(`Cascade: ${rn} → ${pn}`);
      } catch (err) {
        modelToast(err.message);
      }
      busy = false;
      loadModels();
    }
    routerSel.addEventListener('change', applyRoles);
    primarySel.addEventListener('change', applyRoles);
    return card;
  }

  /**
   * One role dropdown for the cascade card. Every registered model is a
   * candidate (the OTHER stage's current pick is excluded so a model can
   * never be both router and primary). The option text shows the endpoint
   * port for local servers and a ⚠ remote marker otherwise, so a pick that
   * disables the cascade (remote router / mismatched endpoint) is visible
   * before saving.
   */
  function cascadeRoleSelect(roleKey, current, allModels, otherPick) {
    const currentId = current && current.id ? current.id : '';
    const label = roleKey === 'router' ? 'Router (Stage 1)' : 'Primary (Stage 2)';
    const loopback = (endpoint) =>
      /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$)/i.test(String(endpoint || ''));
    const opts = ['<option value="">— none —</option>']
      .concat(
        (Array.isArray(allModels) ? allModels : [])
          .filter((m) => m && (!otherPick || m.id !== otherPick.id))
          .map((m) => {
            const note = loopback(m.endpoint) ? (portOf(m) || '') : '⚠ remote';
            const sel = m.id === currentId ? ' selected' : '';
            return `<option value="${escapeHtml(m.id)}"${sel}>${escapeHtml(m.name)}${note ? ' — ' + escapeHtml(note) : ''}</option>`;
          })
      )
      .join('');
    return `
        <label class="cascade-pick" title="Which registered model acts as the ${label}">
          <span class="cascade-pick-label">${label}</span>
          <select class="cascade-role-select" data-role="${roleKey}">${opts}</select>
        </label>`;
  }

  // Set the active model with optimistic UI feedback (green "Active" pill + tag).
  async function setActiveModel(id, card) {
    card.classList.add('model-busy');
    try {
      const res = await fetch(`/api/models/${encodeURIComponent(id)}/activate`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not set active model');
      // Instantly reflect the switch, then re-run the (status-probing) load in the background.
      document.querySelectorAll('.model-card').forEach((c) => {
        const btn = c.querySelector('[data-set]');
        if (c === card) {
          c.classList.add('active-model');
          const tag = document.createElement('span');
          tag.className = 'model-active-tag';
          tag.textContent = 'active';
          c.querySelector('.model-name').appendChild(tag);
          if (btn) { btn.textContent = 'Active'; btn.classList.add('active'); btn.disabled = true; }
        } else {
          c.classList.remove('active-model');
          c.querySelector('.model-active-tag')?.remove();
          if (btn) { btn.textContent = 'Set active'; btn.classList.remove('active'); btn.disabled = false; }
        }
      });
      checkHealth(); // header status may reflect the newly active endpoint
      refreshModelStatus();
      loadModels();  // refresh statuses quietly
    } catch (err) {
      modelToast(err.message);
    } finally {
      card.classList.remove('model-busy');
    }
  }

  async function deleteModel(id) {
    if (!confirm(`Delete model "${id}"? This removes it from the list.`)) return;
    try {
      const res = await fetch(`/api/models/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not delete model');
      loadModels();
    } catch (err) {
      modelToast(err.message);
    }
  }

  // ------------------------------------------------------- model editor modal
  function resetModelForm() {
    modelForm.reset();
    modelFormError.classList.add('hidden');
  }

  /** Rebuild the launch-template dropdown (Default + every template). */
  function fillTemplateSelect(selectedId) {
    modelTemplate.innerHTML =
      '<option value="">Default</option>' +
      state.templates
        .map((t) => `<option value="${escapeHtml(t.id)}"${t.id === selectedId ? ' selected' : ''}>${escapeHtml(t.name)}${t.builtin ? ' (built-in)' : ''}</option>`)
        .join('');
  }

  /** Select a template in the modal, fetching the list first if needed. */
  function selectTemplateValue(id) {
    if (state.templates.length) { modelTemplate.value = id || ''; return; }
    fetch('/api/models/templates')
      .then((r) => r.json())
      .then((d) => {
        state.templates = d && Array.isArray(d.templates) ? d.templates : [];
        fillTemplateSelect(id || '');
      })
      .catch(() => { /* select stays on Default */ });
  }

  function openModelModal(id) {
    resetModelForm();
    fillTemplateSelect('');
    if (id) {
      fetch(`/api/models/${encodeURIComponent(id)}`)
        .then((r) => r.json())
        .then((data) => {
          if (!data.ok) throw new Error(data.error || 'Could not load model');
          const m = data.model;
          modelModalTitle.textContent = 'Edit model';
          modelId.value = m.id;
          modelName.value = m.name;
          modelSlug.value = m.id;
          modelEndpoint.value = m.endpoint;
          modelModelId.value = m.model;
          modelCtx.value = m.contextLength || '';
          modelRole.value = m.role || '';
          selectTemplateValue(m.templateId || '');
          modelName.disabled = false;
        })
        .catch((err) => { modelToast(err.message); return; });
    } else {
      modelModalTitle.textContent = 'Add model';
      modelId.value = '';
      modelName.value = '';
      modelName.disabled = false;
    }
    modalEl.classList.remove('hidden');
    (id ? modelEndpoint : modelName).focus();
  }

  function closeModelModal() {
    modalEl.classList.add('hidden');
  }

  modelForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    modelFormError.classList.add('hidden');
    const isEdit = !!modelId.value;
    const body = {
      id: modelSlug.value.trim(),
      name: modelName.value.trim(),
      endpoint: modelEndpoint.value.trim(),
      model: modelModelId.value.trim(),
      contextLength: parseInt(modelCtx.value, 10) || 8192,
      role: modelRole.value || '',
      templateId: modelTemplate.value || '',
    };
    // Only send apiKey when a new one is typed; blank → keep existing on edit.
    if (modelApiKey.value.trim()) body.apiKey = modelApiKey.value.trim();

    const url = isEdit ? `/api/models/${encodeURIComponent(modelSlug.value.trim())}` : '/api/models';
    const method = isEdit ? 'PUT' : 'POST';
    try {
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        const msg = data.error || (data.errors ? data.errors.join('; ') : 'Could not save model');
        throw new Error(msg);
      }
      closeModelModal();
      loadModels();
      checkHealth();
    } catch (err) {
      modelFormError.textContent = '⚠️ ' + err.message;
      modelFormError.classList.remove('hidden');
    }
  });

  function modelToast(msg) {
    let toast = document.getElementById('skillToast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'skillToast';
      toast.className = 'skill-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = '⚠️ ' + msg;
    toast.classList.add('show');
    clearTimeout(modelToast._t);
    modelToast._t = setTimeout(() => toast.classList.remove('show'), 3200);
  }

  modelsBtn.addEventListener('click', () => { showView('models'); closeSidebar(); loadTemplates(); });
  systemBtn.addEventListener('click', () => { showView('system'); closeSidebar(); });
  modelsBackChat.addEventListener('click', () => showView('chat'));
  modelsRefresh.addEventListener('click', () => loadModels());
  modelsAddBtn.addEventListener('click', () => openModelModal(null));
  $('#modelModalClose').addEventListener('click', closeModelModal);
  $('#modelFormCancel').addEventListener('click', closeModelModal);
  modalEl.addEventListener('click', (e) => { if (e.target === modalEl) closeModelModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!modalEl.classList.contains('hidden')) closeModelModal();
    else if (!templateModalEl.classList.contains('hidden')) closeTemplateModal();
    else if (!webhookModal.classList.contains('hidden')) closeWhModal();
  });

  // ------------------------------------------------------------- templates tab
  /** Switch the Models panel between the Models and Templates tabs. */
  function setModelsTab(tab) {
    state.modelsTab = tab === 'templates' ? 'templates' : 'models';
    const isModels = state.modelsTab === 'models';
    modelsListEl.classList.toggle('hidden', !isModels);
    templatesListEl.classList.toggle('hidden', isModels);
    modelsTabBtn.classList.toggle('active', isModels);
    templatesTabBtn.classList.toggle('active', !isModels);
    modelsTabBtn.setAttribute('aria-selected', isModels);
    templatesTabBtn.setAttribute('aria-selected', !isModels);
    modelsAddBtn.classList.toggle('hidden', !isModels);
    templatesAddBtn.classList.toggle('hidden', isModels);
    modelsRefresh.classList.toggle('hidden', !isModels);
    templatesRefresh.classList.toggle('hidden', isModels);
    modelsExplainer.classList.toggle('hidden', !isModels);
    templatesExplainer.classList.toggle('hidden', isModels);
    if (!isModels && !state.templates.length) loadTemplates();
  }

  /** Load launch templates into state.templates and render the tab. */
  async function loadTemplates() {
    try {
      const [tplRes, modRes] = await Promise.all([
        fetch('/api/models/templates'),
        fetch('/api/models'),
      ]);
      const tplData = await tplRes.json();
      const modData = await modRes.json();
      if (!tplRes.ok || !tplData.ok) throw new Error(tplData.error || 'Could not load templates');
      state.templates = Array.isArray(tplData.templates) ? tplData.templates : [];
      // How many models reference each template (for the card's usage note).
      const usage = {};
      for (const m of (modData && modData.models) || []) {
        if (m && m.templateId) usage[m.templateId] = (usage[m.templateId] || 0) + 1;
      }
      for (const tpl of state.templates) {
        tpl.usage = usage[tpl.id] ? `${usage[tpl.id]} model${usage[tpl.id] === 1 ? '' : 's'} assigned` : '';
      }
      renderTemplates(state.templates);
    } catch (err) {
      templatesListEl.innerHTML = `<div class="fe-muted fs-error">⚠️ ${escapeHtml(err.message)}</div>`;
    }
  }

  function renderTemplates(list) {
    templatesListEl.innerHTML = '';
    if (!list.length) {
      templatesListEl.innerHTML = '<div class="fe-muted">No templates yet. Click "New template" to create one.</div>';
      return;
    }
    for (const tpl of list) templatesListEl.appendChild(templateCard(tpl));
  }

  /** One template card (built-in shows an undeletable Delete button). */
  function templateCard(tpl) {
    const card = document.createElement('div');
    card.className = 'template-card' + (tpl.builtin ? ' builtin' : '');
    const preview = (tpl.args || []).join(' ');
    const n = (tpl.args || []).length;
    card.innerHTML = `
        <div class="template-card-row">
          <div class="template-main">
            <div class="template-name">
              ${escapeHtml(tpl.name)}
              ${tpl.builtin ? '<span class="template-builtin-tag" title="Built-in template — cannot be deleted">built-in</span>' : ''}
              <span class="template-count">${n} flag${n === 1 ? '' : 's'}</span>
            </div>
            ${tpl.description ? `<div class="template-desc">${escapeHtml(tpl.description)}</div>` : ''}
            <code class="template-args" title="Flags applied on launch">${escapeHtml(preview)}</code>
          </div>
        </div>
        <div class="model-actions">
          <span class="fe-muted template-usage" title="Models using this template">${tpl.usage || ''}</span>
          <div class="model-edit-del">
            <button class="model-edit" data-tpl-edit="${escapeHtml(tpl.id)}" title="Edit ${escapeHtml(tpl.name)}">Edit</button>
            <button class="model-del" data-tpl-del="${escapeHtml(tpl.id)}"
              ${tpl.builtin ? 'disabled title="Built-in template cannot be deleted"' : `title="Delete ${escapeHtml(tpl.name)}"`}>Delete</button>
          </div>
        </div>`;
    card.querySelector('[data-tpl-edit]').addEventListener('click', () => openTemplateModal(tpl.id));
    const del = card.querySelector('[data-tpl-del]');
    if (!tpl.builtin) del.addEventListener('click', () => deleteTemplate(tpl.id));
    return card;
  }

  function resetTemplateForm() {
    templateForm.reset();
    templateFormError.classList.add('hidden');
  }

  function openTemplateModal(id) {
    resetTemplateForm();
    if (id) {
      const tpl = state.templates.find((t) => t.id === id);
      if (!tpl) return modelToast('Template not found');
      templateModalTitle.textContent = tpl.builtin ? 'Edit built-in template' : 'Edit template';
      templateIdEl.value = tpl.id;
      templateName.value = tpl.name;
      templateDesc.value = tpl.description || '';
      templateArgs.value = (tpl.args || []).join('\n');
      // Built-in: content editable, identity locked.
      templateName.disabled = !!tpl.builtin;
      templateLockedNote.classList.toggle('hidden', !tpl.builtin);
    } else {
      templateModalTitle.textContent = 'New template';
      templateIdEl.value = '';
      templateName.disabled = false;
      templateLockedNote.classList.add('hidden');
      templateArgs.value = '';
    }
    templateModalEl.classList.remove('hidden');
    (id ? templateArgs : templateName).focus();
  }

  function closeTemplateModal() {
    templateModalEl.classList.add('hidden');
  }

  async function deleteTemplate(id) {
    const tpl = state.templates.find((t) => t.id === id);
    if (!tpl) return;
    if (tpl.builtin) return modelToast('The built-in default template cannot be deleted');
    if (!confirm(`Delete template "${tpl.name}"? Models assigned to it fall back to Default on launch.`)) return;
    try {
      const res = await fetch(`/api/models/templates/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not delete template');
      loadTemplates();
    } catch (err) {
      modelToast(err.message);
    }
  }

  templateForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    templateFormError.classList.add('hidden');
    const id = templateIdEl.value.trim();
    const isBuiltin = id && (state.templates.find((t) => t.id === id) || {}).builtin;
    const body = {
      name: templateName.value.trim(),
      description: templateDesc.value.trim(),
      // Whitespace-separated flags; the textarea shows one per line.
      args: templateArgs.value.split(/\s+/).filter(Boolean),
    };
    const url = id ? `/api/models/templates/${encodeURIComponent(id)}` : '/api/models/templates';
    try {
      const res = await fetch(url, {
        method: id ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        const msg = data.error || (data.errors ? data.errors.join('; ') : 'Could not save template');
        throw new Error(msg);
      }
      closeTemplateModal();
      modelToast(`${isBuiltin ? 'Default template' : 'Template'} saved — applies on the next launch of any model that uses it`);
      loadTemplates();
    } catch (err) {
      templateFormError.textContent = '⚠️ ' + err.message;
      templateFormError.classList.remove('hidden');
    }
  });

  modelsTabBtn.addEventListener('click', () => setModelsTab('models'));
  templatesTabBtn.addEventListener('click', () => setModelsTab('templates'));
  templatesAddBtn.addEventListener('click', () => openTemplateModal(null));
  templatesRefresh.addEventListener('click', () => loadTemplates());
  $('#templateModalClose').addEventListener('click', closeTemplateModal);
  $('#templateFormCancel').addEventListener('click', closeTemplateModal);
  templateModalEl.addEventListener('click', (e) => { if (e.target === templateModalEl) closeTemplateModal(); });

  // ------------------------------------------------------------- file explorer
  const FE_DIR_ICON = `<svg class="fs-ic" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24">
      <path stroke-linecap="round" stroke-linejoin="round"
        d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" /></svg>`;
  const FE_FILE_ICON = `<svg class="fs-ic" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24">
      <path stroke-linecap="round" stroke-linejoin="round"
        d="M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
      <path stroke-linecap="round" stroke-linejoin="round" d="M14 3v5h5" /></svg>`;
  const FE_UP_ICON = `<svg class="fs-ic" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24">
      <path stroke-linecap="round" stroke-linejoin="round" d="M5 15l7-7 7 7" /></svg>`;
  const FE_EDIT_ICON = `<svg class="fs-ic" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24">
      <path stroke-linecap="round" stroke-linejoin="round"
        d="M11 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5M18.5 2.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" /></svg>`;

  function fsParent(rel) {
    const i = rel.lastIndexOf('/');
    return i > 0 ? rel.slice(0, i) : '';
  }

  function formatBytes(n) {
    n = Number(n) || 0;
    if (n >= 1048576) return (n / 1048576).toFixed(2) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return n + ' B';
  }

  function renderBreadcrumb() {
    const parts = state.fsDir ? state.fsDir.split('/') : [];
    fsBreadcrumb.innerHTML = '';
    // root crumb
    const root = document.createElement('span');
    root.className = 'fs-bc-seg' + (parts.length === 0 ? ' current' : '');
    root.textContent = 'Root'; // the project root (contains workspaces/, node_modules, routes…)
    root.addEventListener('click', () => loadFsDir(''));
    fsBreadcrumb.appendChild(root);
    let acc = '';
    parts.forEach((seg, i) => {
      const sep = document.createElement('span');
      sep.className = 'fs-bc-sep';
      sep.textContent = '/';
      fsBreadcrumb.appendChild(sep);
      acc = acc ? acc + '/' + seg : seg;
      const display = seg === 'workspaces' ? 'workspace' : seg; // friendly label for the agent workspace
      const crumb = document.createElement('span');
      crumb.className = 'fs-bc-seg' + (i === parts.length - 1 ? ' current' : '');
      crumb.textContent = display;
      if (i !== parts.length - 1)
        crumb.addEventListener('click', () => loadFsDir(acc));
      fsBreadcrumb.appendChild(crumb);
    });
  }

  function makeFsEntry(name, relPath, type, onClick) {
    const row = document.createElement('div');
    row.className = 'fs-entry ' + type;
    row.title = type === 'directory' ? `Open folder ${name}` : `Open file ${name}`;
    row.innerHTML =
      (type === 'directory'
        ? (relPath === '' ? FE_UP_ICON : FE_DIR_ICON)
        : FE_FILE_ICON) +
      `<span class="fs-name">${escapeHtml(name)}</span>` +
      (type === 'file' ? '<span class="fs-meta">file</span>' : '');
    row.dataset.path = relPath; // consumed by the right-click context menu
    row.dataset.type = type;
    row.addEventListener('click', onClick);
    return row;
  }

  async function loadFsDir(rel) {
    state.fsDir = rel || '';
    closeFsMenu(); // a stale floating menu must never survive a re-render
    fsList.classList.remove('fe-editing'); // leaving any open editor
    renderBreadcrumb();
    fsList.innerHTML = '<div class="fs-muted">Loading…</div>';
    let data;
    try {
      const q = state.fsDir ? '?path=' + encodeURIComponent(state.fsDir) : '';
      const res = await fetch('/api/fs/list' + q);
      data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not list directory');
    } catch (err) {
      fsList.innerHTML = `<div class="fs-muted fs-error">⚠️ ${escapeHtml(err.message)}</div>`;
      return;
    }
    const dirs = data.entries.filter((e) => e.type === 'directory');
    const files = data.entries.filter((e) => e.type === 'file');

    const frag = document.createDocumentFragment();
    if (state.fsDir)
      frag.appendChild(makeFsEntry('..', '', 'dir', () => loadFsDir(fsParent(state.fsDir))));
    dirs.forEach((d) =>
      frag.appendChild(makeFsEntry(d.name, d.path, 'dir', () => loadFsDir(d.path)))
    );
    files.forEach((f) =>
      frag.appendChild(makeFsEntry(f.name, f.path, 'file', () => openFsFile(f)))
    );
    fsList.innerHTML = '';
    if (!frag.childNodes.length) {
      fsList.innerHTML = '<div class="fs-muted">Empty folder</div>';
      return;
    }
    fsList.appendChild(frag);
  }

  async function openFsFile(entry) {
    closeFsMenu(); // a stale floating menu must never survive a re-render
    fsList.classList.remove('fe-editing'); // leaving any open editor
    fsList.innerHTML = '<div class="fs-muted">Loading file…</div>';
    let data;
    try {
      const res = await fetch('/api/fs/read?path=' + encodeURIComponent(entry.path));
      data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not read file');
    } catch (err) {
      fsList.innerHTML = `<div class="fs-muted fs-error">⚠️ ${escapeHtml(err.message)}</div>`;
      return;
    }
    renderFileView(entry, data);
  }

  // --- markdown preview (File Explorer) ----------------------------------
  // marked.parse output is sanitized: only a small tag/attr allowlist
  // survives (scripts, style, event handlers, form controls … are removed
  // or unwrapped), so rendered file content can never execute in the UI.
  const MD_ALLOWED_TAGS = new Set(['H1','H2','H3','H4','H5','H6','P','UL','OL','LI','BLOCKQUOTE','PRE','CODE','STRONG','B','EM','I','A','IMG','HR','BR','TABLE','THEAD','TBODY','TR','TH','TD','DEL','INS','SUP','SUB','DIV','SPAN','DL','DT','DD']);
  function mdRender(md) {
    const src = String(md || '');
    if (typeof marked === 'undefined' || !marked.parse) return escapeHtml(src);
    const tpl = document.createElement('template');
    tpl.innerHTML = marked.parse(src); // parsed in an inert template: no script execution
    const clean = (el) => {
      [...el.children].forEach((child) => {
        const tag = child.tagName.toUpperCase();
        if (!MD_ALLOWED_TAGS.has(tag)) {
          child.replaceWith(...child.childNodes); // unwrap unknown elements, keep text
          return;
        }
        [...child.attributes].forEach((a) => {
          const n = a.name.toLowerCase();
          if (n === 'href') {
            const href = a.value.trim();
            if (!/^(https?:|mailto:|#|\/|\.)/i.test(href)) child.removeAttribute('href');
            else { child.setAttribute('href', href); child.setAttribute('rel', 'noopener noreferrer'); }
          } else if (n !== 'title' && n !== 'alt' && n !== 'src') {
            child.removeAttribute(a.name); // drop style/class/on* — everything else
          }
        });
        clean(child);
      });
    };
    clean(tpl.content);
    return tpl.innerHTML;
  }

  // --- line-number gutter for the code preview -----------------------------
  // Splits (syntax-highlighted) HTML into per-line fragments. hljs spans can
  // wrap ACROSS lines (multi-line comments/strings), so a naive split on '\n'
  // would produce broken tags; instead each fragment records the tags open at
  // the line's START (so closes that land on this line are balanced) and at
  // its END (so they can be closed after the row), and the renderer re-opens /
  // closes them per row — every row stays balanced and tokens keep color.
  function splitHighlightedLines(html) {
    const lines = [];
    let cur = '';
    const stack = []; // {name, tag} — full opening markup is kept so a
    // cross-line span can be re-opened with its class/attrs intact.
    let startStack = [];
    const flush = () => {
      lines.push({ html: cur, start: startStack, end: stack.slice() });
      cur = '';
      startStack = stack.slice();
    };
    for (let i = 0; i < html.length; i++) {
      const ch = html[i];
      if (ch === '<') {
        const m = /^<\/?([A-Za-z][\w-]*)/.exec(html.slice(i));
        if (m) {
          const gt = html.indexOf('>', i);
          if (gt === -1) { cur += ch; continue; }
          cur += html.slice(i, gt + 1);
          if (html[i + 1] === '/') {
            for (let s = stack.length - 1; s >= 0; s--) {
              if (stack[s].name === m[1]) { stack.splice(s, 1); break; }
            }
          } else if (html[gt - 1] !== '/') {
            stack.push({ name: m[1], tag: html.slice(i, gt + 1) });
          }
          i = gt;
          continue;
        }
      }
      if (ch === '\n') { flush(); continue; }
      cur += ch;
    }
    if (cur.length || !lines.length) lines.push({ html: cur, start: startStack, end: stack.slice() });
    return lines;
  }
  const buildRowHtml = (row) =>
    row.start.map((s) => s.tag).join('') + row.html +
    [...row.end].reverse().map((s) => `</${s.name}>`).join('');

  function renderFileView(entry, data) {
    fsList.innerHTML = '';
    // latestContent is the content the preview shows; it is replaced after a
    // successful save so the view reflects what is actually on disk.
    let latestContent = data.content;
    // .md files default to the rendered markdown preview; Raw/Preview toggles
    // back to the plain source view. Non-markdown files always stay raw.
    const isMarkdown = /\.md$/i.test(entry.name);
    let mdMode = isMarkdown;

    // header: back-to-folder + filename + meta + edit action
    const head = document.createElement('div');
    head.className = 'fe-filehead';
    const back = document.createElement('button');
    back.className = 'fe-btn-back';
    back.innerHTML = `${FE_UP_ICON}<span>folder</span>`;
    back.addEventListener('click', () => loadFsDir(fsParent(entry.path)));
    const titleWrap = document.createElement('div');
    titleWrap.className = 'fe-file-title';
    const name = document.createElement('div');
    name.className = 'fe-file-name';
    name.textContent = entry.name;
    const meta = document.createElement('div');
    meta.className = 'fe-file-meta';
    meta.textContent = `${formatBytes(data.bytes)} · ${data.path}`;
    titleWrap.append(name, meta);
    const actions = document.createElement('div');
    actions.className = 'fe-file-actions';
    const mdToggle = document.createElement('button');
    mdToggle.className = 'fe-btn-back' + (mdMode ? ' md-on' : '');
    mdToggle.setAttribute('data-hook', 'fe-md-toggle');
    mdToggle.title = mdMode ? 'Show the raw source' : 'Show the rendered markdown';
    mdToggle.innerHTML = `<span>${mdMode ? 'Raw' : 'Preview'}</span>`;
    mdToggle.addEventListener('click', () => {
      mdMode = !mdMode;
      mdToggle.className = 'fe-btn-back' + (mdMode ? ' md-on' : '');
      mdToggle.title = mdMode ? 'Show the raw source' : 'Show the rendered markdown';
      mdToggle.innerHTML = `<span>${mdMode ? 'Raw' : 'Preview'}</span>`;
      showPreview(latestContent);
    });
    if (isMarkdown) actions.appendChild(mdToggle);
    const editBtn = document.createElement('button');
    editBtn.className = 'fe-btn-back';
    editBtn.innerHTML = `${FE_EDIT_ICON}<span>edit</span>`;
    editBtn.title = 'Edit this file';
    editBtn.addEventListener('click', enterEditMode);
    actions.appendChild(editBtn);
    head.append(back, titleWrap, actions);

    // plain preview (code block + copy button); previewEl is kept so the
    // edit-mode error banner can insert ABOVE the intact preview.
    let previewEl = null;
    function showPreview(content) {
      fsList.classList.remove('fe-editing');
      fsList.innerHTML = '';
      fsList.appendChild(head);
      const copyBtn = document.createElement('button');
      copyBtn.className = 'code-copy';
      copyBtn.textContent = 'copy';
      copyBtn.addEventListener('click', () => {
        navigator.clipboard.writeText(content).then(() => {
          copyBtn.textContent = 'copied!';
          setTimeout(() => (copyBtn.textContent = 'copy'), 1500);
        });
      });
      if (mdMode && isMarkdown) {
        const div = document.createElement('div');
        div.className = 'fe-mdview';
        div.setAttribute('data-hook', 'fe-mdview');
        div.innerHTML = mdRender(content);
        div.appendChild(copyBtn);
        previewEl = div;
        fsList.appendChild(div);
      } else {
        const pre = document.createElement('pre');
        pre.className = 'fe-fileview';
        const code = document.createElement('code');
        code.className = 'fe-lines';
        code.textContent = content;
        try {
          if (typeof hljs !== 'undefined') hljs.highlightElement(code);
        } catch { /* keep plain text */ }
        // restructure into gutter + code rows; cross-line highlight spans are
        // re-opened per row so the token colors survive the split.
        const rows = splitHighlightedLines(code.innerHTML);
        code.innerHTML = '';
        rows.forEach((row, i) => {
          const lineEl = document.createElement('span');
          lineEl.className = 'fe-line';
          const ln = document.createElement('span');
          ln.className = 'fe-ln';
          ln.textContent = String(i + 1);
          const lc = document.createElement('span');
          lc.className = 'fe-lc';
          lc.innerHTML = buildRowHtml(row);
          lineEl.append(ln, lc);
          code.appendChild(lineEl);
        });
        pre.appendChild(code);
        pre.appendChild(copyBtn);
        previewEl = pre;
        fsList.appendChild(pre);
      }
    }

    // edit mode: fetch the FULL content (preview may be truncation-capped —
    // saving a truncated buffer back would corrupt the file), then swap the
    // code block for a monospace textarea + save/cancel bar.
    async function enterEditMode() {
      let full;
      try {
        const res = await fetch('/api/fs/read?path=' + encodeURIComponent(entry.path) + '&full=1');
        full = await res.json();
        if (!res.ok || !full.ok) throw new Error(full.error || 'Could not load the full file content');
      } catch (err) {
        const errEl = document.createElement('div');
        errEl.className = 'fe-muted fs-error';
        errEl.textContent = `⚠️ ${err.message}`;
        if (previewEl && previewEl.isConnected) fsList.insertBefore(errEl, previewEl);
        else fsList.appendChild(errEl);
        return;
      }
      buildEditor(full.content);
    }

    function buildEditor(content) {
      fsList.classList.add('fe-editing');
      fsList.innerHTML = '';
      fsList.appendChild(head);

      const wrap = document.createElement('div');
      wrap.className = 'fe-editor-wrap';

      const ta = document.createElement('textarea');
      ta.className = 'fe-editor';
      ta.value = content;
      ta.spellcheck = false;
      ta.setAttribute('aria-label', `Edit ${entry.name}`);
      ta.setAttribute('data-hook', 'fe-editor');

      const bar = document.createElement('div');
      bar.className = 'fe-editbar';

      const fb = document.createElement('span');
      fb.className = 'fe-save-feedback';

      const cancel = document.createElement('button');
      cancel.className = 'fe-btn-back';
      cancel.textContent = 'cancel';
      cancel.setAttribute('data-hook', 'fe-cancel');

      const save = document.createElement('button');
      save.className = 'fe-action-btn';
      save.textContent = 'Save';
      save.setAttribute('data-hook', 'fe-save');

      let saving = false;
      const setSaving = (on) => {
        saving = on;
        save.disabled = cancel.disabled = on;
        save.classList.toggle('disabled', on);
      };
      const onCancel = () => {
        if (saving) return;
        if (ta.value !== content && !window.confirm('Discard unsaved changes?')) return;
        showPreview(latestContent);
      };
      cancel.addEventListener('click', onCancel);
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !saving) {
          e.preventDefault();
          onCancel();
        }
      });
      save.addEventListener('click', async () => {
        if (saving) return;
        setSaving(true);
        fb.className = 'fe-save-feedback saving';
        fb.textContent = 'Saving…';
        try {
          const res = await fetch('/api/fs/write', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: entry.path, content: ta.value }),
          });
          const out = await res.json();
          if (!res.ok || !out.ok) throw new Error(out.error || 'Save failed');
          latestContent = ta.value;
          fb.className = 'fe-save-feedback saved';
          fb.textContent = 'Saved ✓';
          // brief visual confirmation, then back to the fresh preview
          setTimeout(() => showPreview(latestContent), 800);
        } catch (err) {
          fb.className = 'fe-save-feedback error';
          fb.textContent = `⚠️ ${err.message}`;
          setSaving(false);
        }
      });

      bar.append(cancel, save, fb);
      wrap.append(ta, bar);
      fsList.appendChild(wrap);
      ta.focus();
    }

    showPreview(data.content);
  }

  fileExplorerBtn.addEventListener('click', () => {
    showView('files');
    closeSidebar();
  });
  fsBackChat.addEventListener('click', () => showView('chat'));
  $('#fsGoRoot').addEventListener('click', () => loadFsDir(''));
  $('#fsGoWs').addEventListener('click', () => loadFsDir('workspaces'));

  // ------------------------------------------------------------- file ops
  // Right-click context menu with workspace-scoped file/folder operations.
  // Bound to #fsList ONLY — the native browser menu stays untouched in the
  // editor, the file previews and everywhere outside the workspace tree, so
  // no normal browser shortcuts outside it are hijacked.
  const fsCtxMenu = $('#fsCtxMenu');

  function fsMenuOpen() {
    return fsCtxMenu.classList.contains('open');
  }

  function closeFsMenu() {
    fsCtxMenu.classList.remove('open');
  }

  function showFsMenu(x, y, items) {
    fsCtxMenu.innerHTML = '';
    items.forEach((it) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fe-ctx-item' + (it.danger ? ' danger' : '');
      btn.setAttribute('role', 'menuitem');
      btn.setAttribute('data-hook', 'fe-ctx-item');
      btn.textContent = it.label;
      btn.addEventListener('click', () => {
        closeFsMenu();
        it.run();
      });
      fsCtxMenu.appendChild(btn);
    });
    fsCtxMenu.classList.add('open');
    // Keep the menu inside the viewport (offsets force a synchronous layout).
    const mw = fsCtxMenu.offsetWidth;
    const mh = fsCtxMenu.offsetHeight;
    const pad = 8;
    fsCtxMenu.style.left = Math.max(pad, Math.min(x, (window.innerWidth || 0) - mw - pad)) + 'px';
    fsCtxMenu.style.top = Math.max(pad, Math.min(y, (window.innerHeight || 0) - mh - pad)) + 'px';
  }

  // POST an operation and translate transport/API failures into Error messages
  // the caller can toast. The backend is the containment authority; these
  // wrappers only surface its error text.
  async function fsOp(action, body) {
    const res = await fetch('/api/fs/' + action, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || !out.ok) throw new Error(out.error || 'Operation failed');
    return out;
  }

  function fsJoin(dir, name) {
    return dir ? dir + '/' + name : name;
  }

  async function fsNewItem(kind, baseDir) {
    const dir = typeof baseDir === 'string' && baseDir !== '' ? baseDir : state.fsDir || '';
    const raw = window.prompt(`New ${kind}${dir ? ` in "${dir}"` : ' at the root'}:`);
    if (raw === null) return; // cancelled
    const name = raw.trim();
    if (!name) {
      modelToast(`${kind === 'file' ? 'file' : 'folder'} name must not be empty`);
      return;
    }
    try {
      await fsOp(kind === 'file' ? 'create' : 'mkdir', { path: fsJoin(dir, name) });
      loadFsDir(dir); // immediate refresh of the listing
    } catch (err) {
      modelToast(err.message);
    }
  }

  async function fsRenameItem(entry) {
    const raw = window.prompt(`Rename "${entry.name}" to:`, entry.name);
    if (raw === null) return;
    const name = raw.trim();
    if (!name) {
      modelToast('name must not be empty');
      return;
    }
    try {
      await fsOp('rename', { path: entry.path, new_name: name });
      loadFsDir(state.fsDir);
    } catch (err) {
      modelToast(err.message);
    }
  }

  async function fsMoveItem(entry) {
    const raw = window.prompt(
      `Move "${entry.name}" into folder (relative, e.g. sub/deep; blank = root):`,
      ''
    );
    if (raw === null) return;
    try {
      await fsOp('move', { path: entry.path, to: raw.trim() });
      loadFsDir(state.fsDir);
    } catch (err) {
      modelToast(err.message);
    }
  }

  async function fsDeleteItem(entry) {
    const isDir = entry.type === 'directory';
    const what = isDir ? `"${entry.name}" and everything inside it` : `"${entry.name}"`;
    if (!window.confirm(`Delete ${what}? This cannot be undone.`)) return;
    try {
      await fsOp('delete', { path: entry.path, recursive: isDir });
      loadFsDir(state.fsDir);
    } catch (err) {
      modelToast(err.message);
    }
  }

  function buildFsMenuItems(entry) {
    const items = [];
    // New file / New folder: on empty space and on folders (create INSIDE
    // the right-clicked folder), never on plain files.
    if (!entry || entry.type === 'directory') {
      items.push({ label: 'New file', run: () => fsNewItem('file', entry && entry.path) });
      items.push({ label: 'New folder', run: () => fsNewItem('folder', entry && entry.path) });
    }
    if (entry) {
      items.push({ label: 'Rename…', run: () => fsRenameItem(entry) });
      items.push({ label: 'Move…', run: () => fsMoveItem(entry) });
      items.push({ label: 'Delete', danger: true, run: () => fsDeleteItem(entry) });
    }
    return items;
  }

  fsList.addEventListener('contextmenu', (e) => {
    // While a file is open or being edited the native menu stays available
    // (copy/paste, spellcheck) — the workspace ops only make sense against
    // the directory listing.
    if (fsList.classList.contains('fe-editing')) return;
    if (fsList.querySelector('.fe-fileview, .fe-mdview, .fe-editor-wrap')) return;
    const row = e.target.closest('.fs-entry');
    let entry = null;
    if (row) {
      // The `..` row is the parent link, not a real entry — treat it as
      // empty space (New file / New folder in the current directory).
      const isUpRow = row.classList.contains('dir') && row.dataset.path === '';
      if (!isUpRow) {
        entry = {
          name: row.querySelector('.fs-name') ? row.querySelector('.fs-name').textContent : '',
          path: row.dataset.path || '',
          type: row.classList.contains('dir') ? 'directory' : 'file',
        };
      }
    }
    e.preventDefault(); // suppress the native browser menu inside the listing
    showFsMenu(e.clientX, e.clientY, buildFsMenuItems(entry));
  });

  // Close on outside click, Escape, scroll, resize — never on the menu's own
  // items (they close themselves and run their action).
  document.addEventListener('click', (e) => {
    if (fsMenuOpen() && !fsCtxMenu.contains(e.target)) closeFsMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && fsMenuOpen()) {
      e.preventDefault();
      closeFsMenu();
    }
  });
  fsList.addEventListener('scroll', closeFsMenu);
  window.addEventListener('resize', closeFsMenu);

  // ------------------------------------------------------------- sessions
  async function loadSessions() {
    try {
      const res = await fetch('/api/sessions');
      state.sessions = await res.json();
      // Restore each session's persisted usage record so the context pill
      // shows reported totals immediately after a reload (before any new
      // turn is sent).
      for (const s of state.sessions) {
        if (s && s.usage && s.usage.prompt_tokens != null) {
          state.sessionUsage[s.id] = s.usage;
        }
      }
    } catch {
      state.sessions = [];
    }
    renderSessionList();
    updateBudget();
  }

  function renderSessionList() {
    sessionListEl.innerHTML = '';
    const confirmingId = state.pendingDeleteId;
    state.sessions.forEach((s) => {
      const confirming = s.id === confirmingId;
      const processing = hasActiveStream(s.id);
      const item = document.createElement('div');
      item.className =
        'session-item' +
        (s.id === state.currentId ? ' active' : '') +
        (confirming ? ' confirming' : '');

      // Inline confirm/cancel state replaces the delete button until confirmed.
      item.innerHTML = `
        <span class="thread-icon">💬</span>
        <span class="title">${escapeHtml(s.title)}</span>
        ${processing ? '<span class="session-processing-indicator" title="processing…"></span>' : ''}
        ${confirming
          ? `<span class="del-ask">
               <button class="del-confirm" data-id="${s.id}" title="Confirm delete">✓</button>
               <button class="del-cancel" data-id="${s.id}" title="Cancel">✕</button>
             </span>`
          : `<button class="del" data-id="${s.id}" title="Delete session">✕</button>`}`;

      item.addEventListener('click', (e) => {
        // Row switches the session; control buttons are handled separately.
        if (e.target.closest('.del, .del-confirm, .del-cancel')) return;
        state.pendingDeleteId = null;
        switchSession(s.id);
        closeSidebar();
      });

      const del = item.querySelector('.del');
      if (del)
        del.addEventListener('click', (e) => {
          e.stopPropagation();
          state.pendingDeleteId = s.id; // enter confirm state for this row
          renderSessionList();
        });

      const confirm = item.querySelector('.del-confirm');
      if (confirm)
        confirm.addEventListener('click', (e) => {
          e.stopPropagation();
          state.pendingDeleteId = null;
          deleteSession(s.id);
        });

      const cancel = item.querySelector('.del-cancel');
      if (cancel)
        cancel.addEventListener('click', (e) => {
          e.stopPropagation();
          state.pendingDeleteId = null;
          renderSessionList();
        });

      sessionListEl.appendChild(item);
    });
  }

  async function switchSession(id) {
    const s = state.sessions.find((x) => x.id === id);
    if (!s) return;
    showView('chat'); // a session click always returns to the chat view
    state.pendingDeleteId = null;
    state.currentId = id;
    state.currentMessages = s.messages || [];
    // Usage is keyed per session in state.sessionUsage — no global slot to
    // reset; renderMessages() re-syncs the context pill from this session's
    // own reported record (or the estimate when none exists yet).
    state.attachments = [];
    renderChips();
    renderMessages();
    renderSessionList();
    // Stream re-attachment: if THIS session has a running turn (own reader
    // or a turn recovered from the backend registry), re-attach its buffers
    // to the fresh DOM — the live progress, stop button and timer resume.
    if (hasActiveStream(id)) reattachStreamUI();
    else maybeAdoptRemoteTurn(id);
  }

  async function newChat() {
    showView('chat');
    state.pendingDeleteId = null;
    state.currentId = null;
    state.currentMessages = [];
    state.attachments = [];
    renderChips();
    renderMessages();
    renderSessionList();
    promptInput.focus();
  }

  async function deleteSession(id) {
    await fetch(`/api/sessions/${id}`, { method: 'DELETE' });
    state.sessions = state.sessions.filter((s) => s.id !== id);
    delete state.sessionUsage[id];
    if (state.currentId === id) {
      state.currentId = null;
      state.currentMessages = [];
      renderMessages();
    }
    renderSessionList();
  }

  const PENDING_USAGE_KEY = '__pending_usage__'; // usage captured before a session exists

  async function persistSession(messages, id) {
    // A stream finishing while another session is VIEWED must persist into
    // the STREAM'S session (its own array) — passing (messages, id) makes
    // the target explicit; callers with no args persist the current view.
    const target = Array.isArray(messages) ? messages : state.currentMessages;
    const targetId = typeof id === 'string' ? id : state.currentId;
    if (!target.length) return;
    const title = target.find((m) => m.role === 'user')?.content?.slice(0, 60) || 'New chat';
    const res = await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: targetId || undefined,
        title: title + (title.length >= 60 ? '…' : ''),
        messages: target,
        // Persist this session's last reported usage with the record so a
        // reload restores the context pill from real token counts. New-chat
        // usage still sits under the pending key (its sid is null) — send it
        // along; it is rebased onto the saved id below.
        usage:
          (targetId && state.sessionUsage[targetId]) ||
          state.sessionUsage[PENDING_USAGE_KEY] ||
          null,
      }),
    });
    const saved = await res.json();
    state.currentId = saved.id;
    // A brand-new chat's stream captured usage under its TEMPORARY client
    // sid (currentId is null until the first persist) or the pending key.
    // Rebind that record to the persisted server id — the old global
    // `lastUsage.sessionId` rebind hack is gone (usage is now a per-session
    // map).
    if (targetId && targetId !== saved.id && state.sessionUsage[targetId]) {
      state.sessionUsage[saved.id] = state.sessionUsage[targetId];
      delete state.sessionUsage[targetId];
    } else if (state.sessionUsage[PENDING_USAGE_KEY]) {
      state.sessionUsage[saved.id] = state.sessionUsage[PENDING_USAGE_KEY];
      delete state.sessionUsage[PENDING_USAGE_KEY];
    }
    const idx = state.sessions.findIndex((s) => s.id === saved.id);
    if (idx >= 0) state.sessions[idx] = saved;
    else state.sessions.unshift(saved);
    renderSessionList();
  }

  // ------------------------------------------------------------- render
  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  function renderMessages() {
    messagesEl.innerHTML = '';
    emptyStateEl.style.display = state.currentMessages.length ? 'none' : 'flex';
    state.currentMessages.forEach((m) => {
      if (m.role === 'tool') { appendToolStep(m); return; }
      appendMessage(m.role, m.content, false, m.meta, m.reasoning);
    });
    scrollToBottom();
    updateBudget();
  }

  // Replay a persisted tool-run record (role:'tool') as a collapsible card:
  // tool name, argument preview, outcome badge and time on the summary row;
  // full arguments + output/error inside. Skipped duplicates show ⏭.
  function appendToolStep(m) {
    emptyStateEl.style.display = 'none';
    const args = typeof m.args === 'string' ? m.args : JSON.stringify(m.args || {});
    const cls = m.skipped ? 'skipped' : (m.ok ? 'ok' : 'err');
    const status = m.skipped ? '⏭ skipped' : (m.ok ? '✓ ok' : '✗ failed');
    const when = m.ts ? new Date(m.ts).toLocaleTimeString() : '';
    const details = [];
    if (m.out) details.push(`<div class="ts-block ts-out"><b>output</b><pre>${escapeHtml(m.out)}</pre></div>`);
    if (m.error) details.push(`<div class="ts-block ts-err-c"><b>${m.skipped ? 'notice' : 'error'}</b><pre>${escapeHtml(m.error)}</pre></div>`);
    if (typeof m.code === 'number' && m.code !== 0) details.push(`<div class="ts-code">exit code ${escapeHtml(String(m.code))}</div>`);
    const wrap = document.createElement('div');
    wrap.className = 'msg ts-msg';
    wrap.innerHTML = `
      <details class="tool-step ${cls}">
        <summary>
          <span class="ts-ic">${m.skipped ? '⏭' : '🔧'}</span>
          <span class="ts-name">${escapeHtml(m.tool || 'tool')}</span>
          <span class="ts-args">${escapeHtml(args.slice(0, 160))}${args.length > 160 ? ' …' : ''}</span>
          <span class="ts-status ${cls}">${status}</span>
          ${when ? `<span class="ts-when">${escapeHtml(when)}</span>` : ''}
        </summary>
        <div class="ts-body">
          <div class="ts-block"><b>args</b><pre>${escapeHtml(args)}</pre></div>
          ${details.join('')}
        </div>
      </details>`;
    messagesEl.appendChild(wrap);
    scrollToBottom();
  }

  function appendMessage(role, content, animate = true, meta, reasoning) {
    emptyStateEl.style.display = 'none';
    const wrap = document.createElement('div');
    wrap.className = 'msg ' + (animate ? 'msg' : '');
    if (role === 'user') {
      wrap.className = 'msg msg-user';
      wrap.textContent = content;
    } else {
      wrap.className = 'msg msg-assistant';
      const reasoningHTML =
        reasoning && reasoning.trim()
          ? `<div class="reasoning collapsed"><button class="reasoning-toggle" type="button"><span class="reasoning-dot"></span>Reasoning / Thinking<span class="reasoning-chev">▾</span></button><div class="reasoning-body"><pre class="reasoning-text">${escapeHtml(reasoning)}</pre></div></div>`
          : '';
      wrap.innerHTML = reasoningHTML + marked.parse(content);
      // Bubble-level delegation owns EVERY .reasoning-toggle in this message
      // (live placeholder + history panels): one binding, toggle the panel
      // containing the clicked button.
      wrap.addEventListener('click', (e) => {
        const t = e.target && e.target.closest ? e.target.closest('.reasoning-toggle') : null;
        if (t) {
          const panel = t.closest('.reasoning');
          if (panel) panel.classList.toggle('collapsed');
        }
      });
      if (meta) {
        const metaEl = document.createElement('div');
        metaEl.className = 'msg-meta';
        metaEl.textContent = meta;
        wrap.appendChild(metaEl);
      }
      attachCopyButtons(wrap);
    }
    messagesEl.appendChild(wrap);
    scrollToBottom();
    return wrap;
  }

  function attachCopyButtons(container) {
    container.querySelectorAll('pre').forEach((pre) => {
      const btn = document.createElement('button');
      btn.className = 'code-copy';
      btn.textContent = 'copy';
      btn.addEventListener('click', () => {
        const code = pre.querySelector('code').innerText;
        navigator.clipboard.writeText(code).then(() => {
          btn.textContent = 'copied!';
          setTimeout(() => (btn.textContent = 'copy'), 1500);
        });
      });
      pre.appendChild(btn);
    });
  }

  function scrollToBottom() {
    requestAnimationFrame(() => {
      $('#chatContainer').scrollTop = $('#chatContainer').scrollHeight;
    });
  }

  // ------------------------------------------------------------- context budget
  const RING_CIRC = 97.39; // 2 * pi * r for the SVG ring (r = 15.5)

  function formatTok(n) {
    n = Number(n) || 0;
    if (n >= 10000) return (n / 1000).toFixed(1) + 'k';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
    return String(Math.round(n));
  }

  // "42s" / "1m 12s" — generation duration for the message footer badge.
  function fmtDuration(ms) {
    ms = Number(ms) || 0;
    const s = Math.max(1, Math.round(ms / 1000));
    const m = Math.floor(s / 60);
    return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
  }

  // Badge text for a completed assistant message; null when there is nothing
  // to show (no usage reported — e.g. interrupted requests).
  //
  // CONTRACT: the visible badge carries ONLY this response's own generated
  // tokens — completion_tokens, accumulated server-side across every
  // completion round of the turn (router + tool loop + final answer).
  // Session context (prompt_tokens) NEVER appears on the message footer; the
  // bottom context pill owns that number (updateBudget). KV-cache + speed
  // details live in the footer's title tooltip (genMetaTooltip).
  function genMetaText(u, tg) {
    if (!u) return null;
    const totalTokens = Number(u.completion_tokens) || 0;
    const parts = [];
    if (Number(u.elapsedMs) > 0) parts.push(`⚡ ${fmtDuration(u.elapsedMs)}`);
    if (totalTokens > 0) parts.push(`${formatTok(totalTokens)} tok`);
    return parts.length ? parts.join(' · ') : null;
  }

  // KV-cache / throughput detail for the footer tooltip: `tg` is the
  // llama.cpp `timings` object from the final chunk (prompt_n = tokens
  // actually evaluated this request, so cached = prompt_tokens - prompt_n).
  function genMetaTooltip(u, tg) {
    if (!u || !tg) return null;
    const bits = [];
    const cached = Number.isFinite(tg.prompt_n)
      ? Math.max(0, (Number(u.prompt_tokens) || 0) - Number(tg.prompt_n))
      : null;
    if (cached !== null) bits.push(`${formatTok(cached)} prompt tokens reused from the KV cache`);
    const pp = Number(tg.prompt_per_second);
    const gen = Number(tg.predicted_per_second);
    if (Number.isFinite(pp) && pp > 0 && Number.isFinite(gen) && gen > 0) {
      bits.push(`${pp.toFixed(1)}/${gen.toFixed(1)} prompt/gen tok/s`);
    }
    return bits.length ? bits.join(' · ') : null;
  }

  // Rough token estimate fallback: ~4 chars per token, per message.
  function estimatePromptTokens() {
    return state.currentMessages.reduce(
      (sum, m) => sum + Math.max(1, Math.ceil(((m?.content || '').length) / 4)),
      0
    );
  }

  function computeTokens() {
    // Per-session usage record (state.sessionUsage[id]):
    //   prompt_tokens      — ACCUMULATED input across all completed turns
    //                        (each turn re-reads the whole conversation, so
    //                        this is the true session input consumption)
    //   completion_tokens  — ACCUMULATED output across all completed turns
    //   lastPromptTokens   — the LAST turn's prompt footprint = the active
    //                        context-window usage (drives the bar/ring/pct)
    // Before any turn reports usage the window footprint falls back to a
    // character-based estimate of the visible history; totals stay 0.
    const u = state.currentId ? state.sessionUsage[state.currentId] : null;
    const reported = u && u.prompt_tokens != null;
    return {
      input: reported && Number(u.lastPromptTokens) > 0 ? Number(u.lastPromptTokens) : estimatePromptTokens(),
      totals: reported
        ? { in: Number(u.prompt_tokens) || 0, out: Number(u.completion_tokens) || 0 }
        : { in: 0, out: 0 },
      source: reported ? 'reported' : 'estimated',
    };
  }

  function updateBudget() {
    const win = state.context.window || 8192;
    const { input, totals, source } = computeTokens();
    const total = totals.in + totals.out;
    // Context-window usage: the ACTIVE session's current footprint (last
    // turn's prompt tokens) vs the max context limit (e.g. "2.6k / 65.5k ·
    // 4%") — this is what the ring/bar/pct visualize. The session TOTAL
    // (accumulated In + Out across ALL turns) is the pill's headline and
    // the popover breakdown; output tokens of any single turn never touch
    // the window bar.
    const used = input;
    const pct = Math.min(100, Math.max(0, Math.round((used / win) * 100)));

    // ring + bar colour by usage severity
    const col = pct >= 90 ? 'text-red-500' : pct >= 70 ? 'text-amber-500' : 'text-emerald-500';
    const barCol = pct >= 90 ? 'bg-red-500' : pct >= 70 ? 'bg-amber-500' : 'bg-emerald-500';

    contextRing.style.strokeDashoffset = String(RING_CIRC * (1 - pct / 100));
    contextRing.classList.remove('text-emerald-500', 'text-amber-500', 'text-red-500');
    contextRing.classList.add(col);

    // Pill: accumulated session total + window severity. The window
    // footprint (used/win) stays in the ring + popover headline.
    contextSummary.textContent = `${formatTok(total)} tok · ${pct}%`;
    contextBtn.title =
      `Session total: In ${formatTok(totals.in)} · Out ${formatTok(totals.out)}. ` +
      `Context window: ${formatTok(used)} / ${formatTok(win)} (${pct}%).`;
    // Popover: window footprint headline + bar, then the breakdown.
    $('#ctxTokens').textContent = `${formatTok(used)} / ${formatTok(win)}`;
    $('#ctxPct').textContent = pct + '%';
    const bar = $('#ctxBar');
    bar.style.width = pct + '%';
    bar.classList.remove('bg-emerald-500', 'bg-amber-500', 'bg-red-500');
    bar.classList.add(barCol);
    $('#ctxTotals').textContent =
      `In ${formatTok(totals.in)} + Out ${formatTok(totals.out)} = ${formatTok(total)}`;
    $('#ctxInput').textContent = formatTok(totals.in);
    $('#ctxOutput').textContent = formatTok(totals.out);
    $('#ctxSource').textContent =
      source === 'reported'
        ? 'From llama.cpp usage stats (accumulated per turn).'
        : 'Estimated from message length (~4 chars/token).';
  }

  // ------------------------------------------------------------- popovers
  function closePopovers() {
    contextPopover.classList.add('hidden');
    settingsPopover.classList.add('hidden');
    attachPopover.classList.add('hidden');
    if (reasoningMenu) reasoningMenu.classList.add('hidden');
  }
  contextBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const willOpen = contextPopover.classList.contains('hidden');
    closePopovers();
    if (willOpen) contextPopover.classList.remove('hidden');
  });
  // Reasoning effort & visibility controller (Off|Default|Low|Medium|High):
  // the compose-toolbar brain button opens #reasoningMenu; the chosen level
  // is persisted (pagent.reasoningLevel) and sent with every /api/chat
  // request (body.reasoningLevel -> routes/chat.js -> buildChatPayload ->
  // reasoning_effort / thinking budget). Off ALSO hides every thinking panel
  // (live + history) via body.no-reasoning; the stream keeps arriving and
  // the trace is still stored on the message, so switching back restores it.
  const reasoningToggleBtn = $('#reasoningToggle');
  const REASONING_LEVEL_LABEL = { off: 'Off', default: 'Default', low: 'Low', medium: 'Medium', high: 'High' };
  const applyReasoningVisibility = () => {
    const off = state.reasoningLevel === 'off';
    document.body.classList.toggle('no-reasoning', off);
    if (reasoningToggleBtn) {
      reasoningToggleBtn.classList.toggle('on', !off);
      reasoningToggleBtn.title = off
        ? 'Reasoning: Off — click to change the effort level'
        : `Reasoning effort: ${REASONING_LEVEL_LABEL[state.reasoningLevel] || 'Default'} — click to change`;
    }
    if (reasoningLevelLabel) {
      reasoningLevelLabel.textContent = REASONING_LEVEL_LABEL[state.reasoningLevel] || 'Default';
    }
    if (reasoningMenu) {
      reasoningMenu.querySelectorAll('[data-level]').forEach((btn) => {
        const active = btn.getAttribute('data-level') === state.reasoningLevel;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
      });
    }
  };
  if (reasoningToggleBtn && reasoningMenu) {
    reasoningToggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = reasoningMenu.classList.contains('hidden');
      closePopovers();
      if (willOpen) reasoningMenu.classList.remove('hidden');
    });
    reasoningMenu.addEventListener('click', (e) => {
      const item = e.target && e.target.closest ? e.target.closest('[data-level]') : null;
      if (!item) return;
      state.reasoningLevel = item.getAttribute('data-level') || 'default';
      try { localStorage.setItem('pagent.reasoningLevel', state.reasoningLevel); } catch { /* private mode */ }
      reasoningMenu.classList.add('hidden');
      applyReasoningVisibility();
    });
    applyReasoningVisibility();
  }

  genSettingsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const willOpen = settingsPopover.classList.contains('hidden');
    closePopovers();
    if (willOpen) settingsPopover.classList.remove('hidden');
  });
  [contextPopover, settingsPopover].forEach((p) =>
    p.addEventListener('click', (e) => e.stopPropagation())
  );
  document.addEventListener('click', closePopovers);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closePopovers();
      if (!libViewModalEl.classList.contains('hidden')) closeLibViewModal();
    }
  });

  // ------------------------------------------------------------- settings control
  /** Disable the advanced-params toggle when the ACTIVE model is cloud-hosted
   * (the backend always strips local-only params there — toggling would be
   * misleading). Local active model (or none): enabled, default hint. */
  function applyAdvancedAdaptive(models) {
    if (!advParamsToggle || !advParamsHint) return;
    const act = (models || []).find((m) => m.active) || null;
    const cloud = !act || !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)/i.test(String(act.endpoint || ''));
    advParamsToggle.disabled = cloud;
    advParamsHint.textContent = cloud
      ? 'Active model is cloud-hosted — these parameters are always stripped server-side (providers reject them with HTTP 400).'
      : 'repeat_penalty · repeat_last_n · cache_prompt — sent to local llama.cpp servers only; always stripped for cloud APIs. Disabling also disables KV cache reuse.';
  }
  function applySettingsToUI() {
    tempRange.value = state.settings.temperature;
    tempVal.textContent = Number(state.settings.temperature).toFixed(2);
    toppRange.value = state.settings.top_p;
    toppVal.textContent = Number(state.settings.top_p).toFixed(2);
    maxTokensInput.value = state.settings.max_tokens;
    if (advParamsToggle) advParamsToggle.checked = state.settings.advanced !== false;
  }
  tempRange.addEventListener('input', () => {
    const v = parseFloat(tempRange.value);
    state.settings.temperature = v;
    tempVal.textContent = v.toFixed(2);
  });
  toppRange.addEventListener('input', () => {
    const v = parseFloat(toppRange.value);
    state.settings.top_p = v;
    toppVal.textContent = v.toFixed(2);
  });
  maxTokensInput.addEventListener('input', () => {
    const v = parseInt(maxTokensInput.value, 10);
    if (Number.isFinite(v) && v > 0 && v <= 8192) state.settings.max_tokens = v;
  });
  if (advParamsToggle) {
    advParamsToggle.addEventListener('change', () => {
      state.settings.advanced = advParamsToggle.checked;
    });
  }
  resetSettingsBtn.addEventListener('click', () => {
    state.settings = { temperature: 0.7, top_p: 0.95, max_tokens: 2048, advanced: true };
    applySettingsToUI();
    if (advParamsToggle) advParamsToggle.checked = true;
  });
  applySettingsToUI();

  // ------------------------------------------------------------- slash picker
  // "/" autocomplete: while composing, a caret word starting with "/" lists
  // the enabled skills; arrows + Enter/Tab (or click) insert "/skillname ".
  let pickerSkills = null; // [{ name, description }] enabled skills, lazy cache
  let pickerMatches = [];  // currently rendered subset
  let pickerIndex = 0;     // highlighted row

  function refreshPickerSkills(skills) {
    pickerSkills = (Array.isArray(skills) ? skills : [])
      .filter((s) => s && s.name && s.enabled !== false)
      .map((s) => ({ name: s.name, description: s.description || '' }));
  }

  let pickerSkillsPromise = null;
  function ensurePickerSkills() {
    if (pickerSkills) return Promise.resolve(pickerSkills);
    if (!pickerSkillsPromise) {
      pickerSkillsPromise = (async () => {
        try {
          const res = await fetch('/api/skills');
          const data = await res.json();
          refreshPickerSkills(data && data.skills);
        } catch {
          pickerSkills = [];
        }
        return pickerSkills;
      })();
    }
    return pickerSkillsPromise;
  }

  // The caret word: "/query" at line start or right after whitespace.
  function pickerQuery() {
    const v = promptInput.value;
    const caret = promptInput.selectionStart == null ? v.length : promptInput.selectionStart;
    const m = /(?:^|\s)\/([A-Za-z0-9._-]*)$/.exec(v.slice(0, caret));
    return m ? { query: m[1].toLowerCase(), slashAt: caret - m[1].length - 1 } : null;
  }

  function closeSkillPicker() {
    skillPickerEl.classList.add('hidden');
    skillPickerEl.innerHTML = '';
    pickerMatches = [];
  }

  function paintSkillPicker() {
    for (const item of skillPickerEl.children) {
      item.classList.toggle('active', Number(item.dataset.index) === pickerIndex);
    }
  }

  function renderSkillPicker(list) {
    skillPickerEl.innerHTML = '';
    pickerMatches = list;
    pickerIndex = Math.min(pickerIndex, Math.max(0, list.length - 1));
    list.forEach((s, i) => {
      const item = document.createElement('div');
      item.className = 'skill-picker-item' + (i === pickerIndex ? ' active' : '');
      item.dataset.index = String(i);
      item.innerHTML =
        `<span class="skill-picker-name">/${escapeHtml(s.name)}</span>` +
        (s.description ? `<span class="skill-picker-desc">${escapeHtml(s.description)}</span>` : '');
      item.addEventListener('mousedown', (e) => e.preventDefault()); // keep textarea focus
      item.addEventListener('click', () => acceptSkillPick(i));
      skillPickerEl.appendChild(item);
    });
  }

  async function maybeOpenSkillPicker() {
    const q = pickerQuery();
    if (!q) return closeSkillPicker();
    await ensurePickerSkills();
    const now = pickerQuery();
    if (!now) return closeSkillPicker(); // input moved on while fetching
    const matches = (pickerSkills || [])
      .filter((s) => s.name.toLowerCase().includes(now.query))
      .sort((a, b) => {
        const ap = a.name.toLowerCase().startsWith(now.query) ? 0 : 1;
        const bp = b.name.toLowerCase().startsWith(now.query) ? 0 : 1;
        return ap - bp || a.name.localeCompare(b.name);
      });
    if (!matches.length) return closeSkillPicker();
    renderSkillPicker(matches);
    skillPickerEl.classList.remove('hidden');
  }

  function acceptSkillPick(i) {
    const s = pickerMatches[i];
    const q = pickerQuery();
    if (!s || !q) return closeSkillPicker();
    const v = promptInput.value;
    // Insert the bare on-disk skill name — NO leading slash. The "/" is only
    // the picker trigger; a slash-prefixed name would reach the backend as
    // "/print_datetime" and fail slug validation (the backend now tolerates
    // the slash form too, but the message should carry the real name).
    const insert = `${s.name} `;
    // Replace the typed "/query" (slash at q.slashAt, query after it) with
    // the full "skillname " mention.
    promptInput.value = v.slice(0, q.slashAt) + insert + v.slice(q.slashAt + q.query.length + 1);
    const caret = q.slashAt + insert.length;
    promptInput.setSelectionRange(caret, caret);
    autoResize();
    closeSkillPicker();
    promptInput.focus();
  }

  // Close when clicking anywhere outside the picker (item clicks use
  // mousedown-preventDefault so the textarea never blurs mid-insert).
  document.addEventListener('click', (e) => {
    if (!skillPickerEl.classList.contains('hidden') && !skillPickerEl.contains(e.target)) closeSkillPicker();
  });

  // ------------------------------------------------------------- gen timer
  // Live "⏱ Ns…" pill in the compose toolbar while the agent is working
  // (queue wait + tool loop + generation); hidden when idle.
  let genStartedAt = 0;
  let genTimerInterval = null;

  function paintGenTimer() {
    const s = Math.max(0, Math.round((Date.now() - genStartedAt) / 1000));
    genTimerEl.textContent =
      `⏱ ${s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`}…`;
  }

  function startGenTimer(from) {
    // Re-attach support: `from` restores the ORIGINAL turn start so the
    // elapsed counter is seamless across session switches.
    genStartedAt = typeof from === 'number' ? from : Date.now();
    genTimerEl.classList.remove('hidden');
    paintGenTimer();
    clearInterval(genTimerInterval);
    genTimerInterval = setInterval(paintGenTimer, 1000);
  }

  function stopGenTimer() {
    clearInterval(genTimerInterval);
    genTimerInterval = null;
    genTimerEl.classList.add('hidden');
    genTimerEl.textContent = '';
  }

  // ------------------------------------------------------------- input
  function autoResize() {
    promptInput.style.height = 'auto';
    promptInput.style.height = Math.min(promptInput.scrollHeight, 192) + 'px';
  }
  promptInput.addEventListener('input', () => {
    autoResize();
    maybeOpenSkillPicker();
  });

  promptInput.addEventListener('keydown', (e) => {
    const pickerOpen = !skillPickerEl.classList.contains('hidden');
    if (pickerOpen && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) {
      e.preventDefault();
      e.stopImmediatePropagation(); // never send or leave the input while picking
      if (e.key === 'ArrowDown') { pickerIndex = (pickerIndex + 1) % pickerMatches.length; paintSkillPicker(); }
      else if (e.key === 'ArrowUp') { pickerIndex = (pickerIndex - 1 + pickerMatches.length) % pickerMatches.length; paintSkillPicker(); }
      else if (e.key === 'Enter' || e.key === 'Tab') { acceptSkillPick(pickerIndex); }
      else if (e.key === 'Escape') { closeSkillPicker(); }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });

  sendBtn.addEventListener('click', () => {
    if (state.streaming) {
      stopGeneration();
    } else {
      sendMessage();
    }
  });

  // ------------------------------------------------------------- chat
  // Reasoning / thinking stream state machine — pure and DOM-free so it can
  // be unit-tested through window.__streamHooks (see the UI test harness).
  // pumpStream splits <thinking>…</thinking> blocks (DeepSeek-R1 style, e.g.
  // llama.cpp distills) out of the content stream into the reasoning trace,
  // tolerating tags split arbitrarily across SSE chunks. Reasoning deltas
  // arriving in their own field (OpenRouter `reasoning` — the relay sends
  // them as delta.reasoning) bypass pumpStream and append directly.
  const THINK_OPEN = '<thinking>';
  const THINK_CLOSE = '</thinking>';
  function streamState() {
    return { mode: 'answer', raw: '', text: '', reasoning: '' };
  }
  function isPartialThinkTag(tail) {
    if (!/^\s{0,2}<[a-z]*$/.test(tail) || tail.length >= 12) return false;
    const name = tail.replace(/^\s{0,2}/, '');
    return name.length > 0 && THINK_OPEN.startsWith(name);
  }
  function isPartialCloseTag(tail) {
    return tail.length > 0 && tail.length < THINK_CLOSE.length && THINK_CLOSE.startsWith(tail);
  }
  function pumpStream(st, delta) {
    st.raw += delta;
    for (;;) {
      if (st.mode === 'thinking') {
        const ci = st.raw.indexOf(THINK_CLOSE);
        if (ci === -1) {
          // Hold a trailing PARTIAL close tag across chunks (e.g. '</th' +
          // 'inking>…') — appending it to the reasoning trace would leak the
          // tag and, worse, the next chunk would complete the tag inside the
          // trace ('</th' + 'inking>…' contains no full tag for indexOf).
          if (isPartialCloseTag(st.raw.slice(-(THINK_CLOSE.length - 1)))) break;
          st.reasoning += st.raw;
          st.raw = '';
          break;
        }
        st.reasoning += st.raw.slice(0, ci);
        st.raw = st.raw.slice(ci + THINK_CLOSE.length);
        st.mode = 'answer';
        continue;
      }
      const oi = st.raw.indexOf(THINK_OPEN);
      if (oi === -1) {
        if (isPartialThinkTag(st.raw.slice(-12))) break; // hold for the next chunk
        st.text += st.raw;
        st.raw = '';
        break;
      }
      if (oi > 0) st.text += st.raw.slice(0, oi);
      st.raw = st.raw.slice(oi + THINK_OPEN.length);
      st.mode = 'thinking';
    }
  }
  window.__streamHooks = { streamState, pumpStream, THINK_OPEN, THINK_CLOSE, state: () => state, renderMessages, appendMessage };

  // Fetch /api/chat with ONE automatic retry on transport-level failures only
  // (never on user abort). Server-side, the request queue already retries
  // transient upstream errors, so a queued request recovers on its own.
  async function fetchChat(body, signal) {
    try {
      return await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      await new Promise((r) => setTimeout(r, 1000));
      return fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    }
  }

  // --------------------------------------------------------------------
  // Per-session stream re-attachment
  // --------------------------------------------------------------------
  // A running turn belongs to its SESSION, not to the current view: the
  // reader keeps consuming into the stream record while the user is on
  // another session, and switching back re-attaches the buffers to fresh
  // DOM (buildAssistantBubble + replay) instead of freezing on stale node
  // references. The sidebar pulse, the stop button and the timer all read
  // the same registry, so they stay synchronized.

  /** Build the assistant bubble scaffolding; returns live element refs. */
  function buildAssistantBubble() {
    const el = appendMessage(
      'assistant',
      `<div class="agent-status hidden"></div>` +
        `<div class="reasoning hidden collapsed">` +
        `<button class="reasoning-toggle" type="button"><span class="reasoning-dot"></span>Reasoning / Thinking<span class="reasoning-chev">▾</span></button>` +
        `<div class="reasoning-body"><pre class="reasoning-text"></pre></div>` +
        `</div>` +
        `<div class="agent-content"><span class="typing"><span></span><span></span><span></span></span></div>`
    );
    return {
      assistantEl: el,
      statusEl: el.querySelector('.agent-status'),
      reasoningEl: el.querySelector('.reasoning'),
      reasoningTextEl: el.querySelector('.reasoning-text'),
      contentEl: el.querySelector('.agent-content'),
    };
  }

  function hasActiveStream(sid) {
    const s = state.activeStreams[sid];
    return !!s && !s.done;
  }

  /** Re-attach the current view to its session's running stream. The DOM
   *  was re-rendered by switchSession, so stale refs are replaced by fresh
   *  ones and the buffered state (statuses, reasoning, partial text) is
   *  replayed; the timer restarts from the ORIGINAL turn start. */
  function reattachStreamUI() {
    const stream = state.activeStreams[state.currentId];
    if (!stream || stream.done) return;
    stream.refs = buildAssistantBubble();
    const { statusEl, contentEl, reasoningEl, reasoningTextEl } = stream.refs;
    for (const msg of stream.statuses) {
      const line = document.createElement('div');
      line.className = 'tool-line' + (msg && msg.trim().startsWith('\u26a0') ? ' err' : '');
      line.textContent = msg;
      statusEl.appendChild(line);
    }
    if (stream.statuses.length) statusEl.classList.remove('hidden');
    if (stream.reasoning) {
      reasoningEl.classList.remove('hidden');
      reasoningEl.classList.remove('collapsed');
      reasoningTextEl.textContent = stream.reasoning.trim();
    }
    if (stream.text) {
      contentEl.innerHTML = '';
      contentEl.textContent = stream.text;
    }
    startGenTimer(stream.startedAt);
    syncStreamingUI();
    scrollToBottom();
  }

  /** Stop button / send-gate reflect the CURRENT VIEW's stream while the
   *  global send-gate stays on while ANY stream runs (backend FIFO-queues
   *  concurrent requests). */
  function syncStreamingUI() {
    const anyActive = Object.values(state.activeStreams).some((s) => !s.done);
    state.streaming = anyActive;
    if (hasActiveStream(state.currentId)) setStreamingUI(true);
    else setStreamingUI(false);
  }

  let remotePollTimer = null;

  /** Adopt a turn we LOST the reader for (hard refresh mid-turn): the
   *  backend registry (GET /api/chat/state/:sessionId) still mirrors it.
   *  Only when no own stream exists — the live reader always wins. */
  function maybeAdoptRemoteTurn(sid) {
    if (hasActiveStream(sid) || sid == null) return;
    fetch(`/api/chat/state/${encodeURIComponent(String(sid))}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((st) => {
        if (!st || !st.active) return;
        state.activeStreams[sid] = {
          sessionId: sid,
          abort: null,
          startedAt: Date.now(),
          statuses: st.statuses || [],
          text: st.text || '',
          reasoning: '',
          sessionMessages: null, // resolved at finalize from the sessions store
          refs: null,
          done: false,
          remote: true,
        };
        renderSessionList();
        if (state.currentId === sid) reattachStreamUI();
        clearInterval(remotePollTimer);
        remotePollTimer = setInterval(() => pollRemoteTurn(sid), 1200);
      })
      .catch(() => {});
  }

  /** Poll a remotely adopted turn until it finishes, then fold the final
   *  text into the session store (the client owns persistence, so a turn
   *  completed while the client was away is recovered from the registry). */
  async function pollRemoteTurn(sid) {
    const stream = state.activeStreams[sid];
    if (!stream) { clearInterval(remotePollTimer); remotePollTimer = null; return; }
    let st = null;
    try {
      const r = await fetch(`/api/chat/state/${encodeURIComponent(String(sid))}`);
      st = r.ok ? await r.json() : null;
    } catch { return; } // transient — keep polling
    stream.statuses = st ? st.statuses : stream.statuses;
    stream.text = st ? st.text : stream.text;
    if (state.currentId === sid && stream.refs) {
      // Live re-sync of the replayed bubble.
      const { statusEl, contentEl } = stream.refs;
      statusEl.innerHTML = '';
      for (const msg of stream.statuses) {
        const line = document.createElement('div');
        line.className = 'tool-line' + (msg && msg.trim().startsWith('\u26a0') ? ' err' : '');
        line.textContent = msg;
        statusEl.appendChild(line);
      }
      if (stream.statuses.length) statusEl.classList.remove('hidden');
      if (stream.text && contentEl.textContent !== stream.text) contentEl.textContent = stream.text;
      scrollToBottom();
    }
    if (st && !st.active) {
      clearInterval(remotePollTimer);
      remotePollTimer = null;
      delete state.activeStreams[sid];
      renderSessionList();
      // Fold the recovered final text into the persisted session.
      const sess = state.sessions.find((x) => x.id === sid);
      if (sess && stream.text) {
        sess.messages = sess.messages || [];
        sess.messages.push({ role: 'assistant', content: stream.text });
        persistSession(sess.messages, sid);
        if (state.currentId === sid) {
          renderMessages();
          const refs = buildAssistantBubble();
          stream.refs = refs;
          refs.contentEl.innerHTML = marked.parse(stream.text);
          attachCopyButtons(refs.contentEl);
          scrollToBottom();
          syncStreamingUI();
        }
      } else {
        syncStreamingUI();
      }
    }
  }

  async function sendMessage() {
    const text = promptInput.value.trim();
    if (!text || state.streaming) return;

    // The stream belongs to THIS SESSION: the record keeps buffering while
    // the user visits other sessions, and all message pushes go to the
    // session's OWN array (state.currentMessages is re-pointed on every
    // switchSession — writing it directly would corrupt another session).
    const sid = state.currentId;
    const sessionMessages = state.currentMessages;

    // Attachments queued via the paperclip: snapshot them for this message,
    // render them inside the user bubble, then clear the compose row.
    const sentAttachments = state.attachments.slice();

    state.currentMessages.push({ role: 'user', content: text });
    promptInput.value = '';
    autoResize();
    if (sentAttachments.length) {
      const wrap = appendMessage('user', text);
      const chips = document.createElement('div');
      chips.className = 'msg-attach-chips';
      chips.innerHTML = sentAttachments
        .map((a) => `<span class="attach-chip static">📎 ${escapeHtml(a.name)}</span>`)
        .join('');
      wrap.appendChild(chips);
      state.attachments = [];
      renderChips();
    } else {
      appendMessage('user', text);
    }
    setStreamingUI(true);
    startGenTimer();
    // Optimistic badge: the request is out — show the model as active even
    // before the next status poll picks up the prefill phase.
    if (state.modelStatus) renderModelStatus({ ...state.modelStatus, busy: true });

    // Per-session stream record: buffers + abort + DOM refs. Registered
    // BEFORE the fetch so the sidebar pulse appears immediately.
    const stream = {
      sessionId: sid,
      abort: null, // assigned once the AbortController exists (below)
      startedAt: Date.now(),
      statuses: [],
      text: '',
      reasoning: '',
      sessionMessages,
      refs: null,
      done: false,
    };
    state.activeStreams[sid] = stream;
    renderSessionList(); // pulse indicator for this session

    // assistant placeholder: status feed (hidden) + reasoning panel + content
    // slot (typing first). The reasoning panel appears only once reasoning
    // tokens arrive; it is auto-open while thinking and collapses on
    // completion (the toggle re-expands it at any time).
    stream.refs = buildAssistantBubble();
    // LIVE refs: reattachStreamUI() replaces stream.refs when the user
    // switches back mid-turn — every DOM write must read the CURRENT refs
    // (a one-time destructure would keep writing into the detached bubble).
    const refs = () => stream.refs || {};
    // Live-stream accumulation: reasoning trace + visible answer text,
    // split/pumped per SSE delta (see pumpStream above).
    const st = streamState();
    // View check evaluated at USE time: the user may switch sessions
    // mid-stream; handleData re-evaluates per event, the completion/finally
    // paths below re-check when they run.
    const viewingNow = () => sid === state.currentId;
    let typingOn = true;
    const addToolStatus = (msg) => {
      if (typingOn) { typingOn = false; refs().contentEl.innerHTML = ''; }
      refs().statusEl.classList.remove('hidden');
      const line = document.createElement('div');
      line.className = 'tool-line' + (msg && msg.trim().startsWith('\u26a0') ? ' err' : '');
      line.textContent = msg || '';
      refs().statusEl.appendChild(line);
      scrollToBottom();
    };
    let reqUsage = null; // usage from THIS request only (tokens + elapsedMs)
    let reqTimings = null; // llama.cpp timings from this request (cache + speeds)
    const captureUsage = (u) => {
      reqUsage = u;
      // Record under the STREAM's session — not state.currentId (view).
      // Per-session map: switching sessions never clobbers another
      // session's totals, and the record persists with the session. A
      // brand-new chat (sid null) parks under the pending key until the
      // first persistSession rebinds it to the server id.
      //
      // ACCUMULATION: the backend emits one usage chunk per completed turn
      // (completion_tokens already summed across that turn's tool-loop
      // rounds; prompt_tokens = the final context footprint). Adding each
      // turn's numbers to the stored record yields the TRUE total tokens
      // consumed across the whole session (every turn re-reads the full
      // conversation, so input truly accumulates). lastPromptTokens keeps
      // the window FOOTPRINT of the latest turn for the context bar.
      const key = sid || PENDING_USAGE_KEY;
      const prev = state.sessionUsage[key];
      const pIn = Number(u.prompt_tokens) || 0;
      const pOut = Number(u.completion_tokens) || 0;
      state.sessionUsage[key] = {
        prompt_tokens: (prev ? Number(prev.prompt_tokens) || 0 : 0) + pIn,
        completion_tokens: (prev ? Number(prev.completion_tokens) || 0 : 0) + pOut,
        lastPromptTokens: pIn || (prev ? prev.lastPromptTokens || 0 : 0),
        ts: Date.now(),
      };
    };
    const captureTimings = (t) => { reqTimings = t; };

    const apiMessages = state.currentMessages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ role: m.role, content: m.content }));

    // abortable stream
    const ac = new AbortController();
    state.abortController = ac;
    stream.abort = ac;
    let full = ''; // accumulated assistant text, visible to the abort handler

    // Paint the current stream state into the DOM without re-parsing the
    // whole markdown on every token (no flicker); plain text while
    // streaming, markdown once at the end. The reasoning panel shows live
    // and auto-opens while tokens are arriving.
    const liveRender = () => {
      if (typingOn && (st.text || st.reasoning)) {
        typingOn = false;
        refs().contentEl.innerHTML = '';
      }
      if (refs().contentEl.textContent !== st.text) refs().contentEl.textContent = st.text;
      if (st.reasoning) {
        refs().reasoningEl.classList.remove('hidden');
        refs().reasoningEl.classList.remove('collapsed');
        refs().reasoningEl.classList.add('streaming');
        refs().reasoningTextEl.textContent = st.reasoning.trim();
      }
      // The final answer has started: thinking is done — stop the pulsing
      // dot and collapse the panel (the toggle re-expands it anytime).
      if (st.text && refs().reasoningEl.classList.contains('streaming')) {
        refs().reasoningEl.classList.remove('streaming');
        refs().reasoningEl.classList.add('collapsed');
      }
      scrollToBottom();
    };

    // Completion-time reasoning panel finalization: stop the pulsing dot and
    // collapse the panel (the toggle re-expands it); hide it entirely when
    // nothing was streamed.
    const pushReasoning = (reasoning) => {
      refs().reasoningEl.classList.remove('streaming');
      refs().reasoningEl.classList.add('collapsed');
      if (!reasoning) refs().reasoningEl.classList.add('hidden');
    };

    const handleData = (json) => {
      // DOM writes below only apply while THIS session is the visible one;
      // buffering into the stream record happens ALWAYS so a re-attach can
      // replay everything.
      const viewing = sid === state.currentId;
      if (json.type === 'tool') {
        // Durable tool-step record: persisted into the session's OWN history
        // (state.currentMessages is re-pointed per view — never coroutine
        // into it) so tool rounds survive session switches/refreshes;
        // renderMessages replays them as collapsible cards. Live activity
        // stays in the transient ⚙ status feed — no DOM duplication.
        sessionMessages.push({
          role: 'tool',
          tool: json.tool,
          args: json.args,
          ok: json.ok === true,
          skipped: json.skipped === true,
          code: json.code,
          out: json.out,
          error: json.error,
          ts: json.ts || Date.now(),
        });
        return;
      }
      if (json.type === 'status') {
        stream.statuses.push(json.message || '');
        if (viewing) addToolStatus(json.message || '');
        return;
      }
      if (json.type === 'round') {
        // Round boundary: the backend streams EVERY round's deltas live; a
        // non-final round (tool-call JSON, ROUTE_TO_PRIMARY markers) must
        // not stick as the visible answer — wipe it. The final round's
        // event (final:true) leaves the live text in place.
        if (!json.final) {
          const had = !!(st.text || st.reasoning);
          st.text = '';
          st.reasoning = '';
          st.raw = '';
          st.mode = 'answer';
          full = '';
          stream.text = '';
          stream.reasoning = '';
          if (viewing && had) {
            refs().contentEl.textContent = '';
            refs().reasoningEl.classList.add('hidden');
            refs().reasoningTextEl.textContent = '';
          }
        }
        return;
      }
      const d = json.choices?.[0]?.delta || {};
      if (typeof d.reasoning === 'string' && d.reasoning) {
        st.reasoning += d.reasoning;
        stream.reasoning = st.reasoning;
      }
      if (typeof d.content === 'string' && d.content) pumpStream(st, d.content);
      if (st.text !== full) {
        full = st.text;
        stream.text = full;
      }
      if (viewing && (st.text || st.reasoning)) liveRender();
      if (json.usage) captureUsage(json.usage);
      if (json.timings) captureTimings(json.timings);
    };

    try {
      const res = await fetchChat(
        {
          messages: apiMessages,
          stream: true,
          // Session id for the turn-state registry: enables backend re-attach
          // (GET /api/chat/state/:sessionId) after a lost reader. Never part
          // of the model history.
          sessionId: sid || undefined,
          generation: { ...state.settings },
          reasoningLevel: state.reasoningLevel,
          ...(sentAttachments.length
            ? { attachments: sentAttachments.map((a) => ({ id: a.id })) }
            : {}),
        },
        ac.signal
      );

      // Polite queue feedback: when a previous request is still streaming we
      // were FIFO-queued — show the position instead of letting the user
      // wonder why nothing happens.
      const queuePos = Number(res.headers.get('X-Queue-Position'));
      if (queuePos > 1) {
        addToolStatus(`⏳ Queue position ${queuePos} — waiting for the previous request to finish…`);
      }

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }

      // Stream SSE: consume status events (tool activity), content deltas, usage.
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const data = trimmed.slice(5).trim();
          if (data === '[DONE]') continue;
          try { handleData(JSON.parse(data)); } catch { /* partial chunk */ }
        }

        if (viewingNow() && full) {
          // Live plain-text paint per chunk (markdown only at the end) —
          // re-parsing the whole message on every token flickers and stalls
          // on long outputs; textContent stays smooth at any token rate.
          if (refs().contentEl.textContent !== full) refs().contentEl.textContent = full;
          scrollToBottom();
        }
      }

      // flush remaining buffer
      if (buffer.trim().startsWith('data:')) {
        const data = buffer.trim().slice(5).trim();
        if (data && data !== '[DONE]') {
          try { handleData(JSON.parse(data)); } catch { /* ignore */ }
        }
      }

      // If the only output was an error status, surface it instead of an empty answer.
      if (!full && !st.reasoning) {
        const errStatus = stream.statuses.find((s) => s && s.trim().startsWith('\u26a0'));
        if (errStatus) {
          refs().contentEl.innerHTML =
            `<div class="text-red-500 dark:text-red-400 font-medium">⚠️ ${escapeHtml(errStatus.replace(/^\u26a0\s*/, ''))}</div>`;
          scrollToBottom();
          return; // finally still runs
        }
        throw new Error('Empty response from llama.cpp');
      }

      const metaText = genMetaText(reqUsage, reqTimings);
      sessionMessages.push({
        role: 'assistant',
        content: full,
        ...(st.reasoning ? { reasoning: st.reasoning.trim() } : {}),
        meta: metaText,
      });
      if (viewingNow()) {
        pushReasoning(st.reasoning);
        refs().contentEl.innerHTML = marked.parse(full);
        attachCopyButtons(refs().contentEl);
        if (metaText) {
          const metaEl = document.createElement('div');
          metaEl.className = 'msg-meta';
          metaEl.textContent = metaText;
          // KV-cache / throughput detail moves to the hover tooltip so the
          // visible badge stays strictly "duration · this response's tokens".
          const tip = genMetaTooltip(reqUsage, reqTimings);
          if (tip) metaEl.title = 'Footer badges: duration + tokens generated by this response only. ' + tip;
          refs().assistantEl.appendChild(metaEl);
        }
        scrollToBottom();
      }
      await persistSession(sessionMessages, sid);
      updateBudget();
    } catch (err) {
      const aborted = err && err.name === 'AbortError';
      if (aborted) {
        // User pressed Stop: freeze whatever partial response arrived.
        if (full || st.reasoning) {
          sessionMessages.push({
            role: 'assistant',
            content: full,
            ...(st.reasoning ? { reasoning: st.reasoning.trim() } : {}),
            meta: genMetaText(reqUsage, reqTimings),
          });
          if (viewingNow()) {
            pushReasoning(st.reasoning);
            refs().contentEl.innerHTML = marked.parse(full);
            attachCopyButtons(refs().contentEl);
            const note = document.createElement('div');
            note.className = 'stop-note';
            note.textContent = '⏹ Generation stopped — partial response kept.';
            messagesEl.appendChild(note);
            scrollToBottom();
          }
        } else if (viewingNow()) {
          // Stopped before any content arrived — drop the typing placeholder
          // but keep the user's message. Reset the assistant slot cleanly.
          refs().assistantEl.remove();
        }
        await persistSession(sessionMessages, sid);
        updateBudget();
      } else {
        if (viewingNow()) {
          refs().contentEl.innerHTML =
            `<div class="text-red-500 dark:text-red-400 font-medium">⚠️ ${escapeHtml(err.message)}</div>` +
            `<div class="text-sm mt-1 text-gray-500 dark:text-gray-400">This request was retried automatically. If it keeps failing, the active model endpoint may be unavailable — check the Models panel or the llama.cpp server.</div>`;
          scrollToBottom();
        }
      }
    } finally {
      if (state.abortController === ac) state.abortController = null;
      stream.done = true;
      delete state.activeStreams[sid];
      renderSessionList(); // pulse off for this session
      // The footer ⏱ pill is a GLOBAL agent-activity indicator: it keeps
      // counting while ANY stream is live (a turn finishing for a session
      // the user is NOT viewing must not strand it), and it hides when the
      // LAST stream completes — this is the only place a live timer can
      // end (normal done, error, and abort all funnel through this block).
      if (!Object.values(state.activeStreams).some((s) => !s.done)) stopGenTimer();
      syncStreamingUI();
      refreshModelStatus(); // badge returns to the real lifecycle state
    }
  }

  function stopGeneration() {
    // Stop targets the ACTIVE VIEW's stream (per-session registry); a
    // stream running for another session keeps going in the background.
    const s = state.activeStreams[state.currentId];
    if (s && !s.done) s.abort.abort();
    else if (state.abortController) state.abortController.abort();
  }

  const SEND_ICON = `<svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
      <path stroke-linecap="round" stroke-linejoin="round" d="M5 12h14M13 5l7 7-7 7" />
    </svg>`;
  const STOP_ICON = `<svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
      <rect x="7" y="7" width="10" height="10" rx="1.5" />
    </svg>`;

  function setStreamingUI(on) {
    state.streaming = on;
    if (on) {
      sendBtn.title = 'Stop (interrupt generation)';
      sendBtn.innerHTML = STOP_ICON;
      sendBtn.classList.remove('bg-blue-600', 'hover:bg-blue-700', 'disabled:opacity-40', 'disabled:cursor-not-allowed');
      sendBtn.classList.add('bg-red-600', 'hover:bg-red-700', 'stop-active');
    } else {
      sendBtn.title = 'Send (Enter)';
      sendBtn.innerHTML = SEND_ICON;
      sendBtn.classList.remove('bg-red-600', 'hover:bg-red-700', 'stop-active');
      sendBtn.classList.add('bg-blue-600', 'hover:bg-blue-700');
      sendBtn.disabled = false;
    }
  }

  // ------------------------------------------------------------- health
  async function checkHealth() {
    try {
      const res = await fetch('/api/health');
      const data = await res.json();
      const up = data.llama?.up;
      if (up) {
        statusDot.className = 'w-2 h-2 rounded-full bg-emerald-500';
        statusText.textContent = 'llama.cpp connected';
      } else {
        statusDot.className = 'w-2 h-2 rounded-full bg-red-500';
        statusText.textContent = 'llama.cpp offline';
      }
      // Update the true context window reported by the model server
      if (data.contextWindow && Number.isFinite(data.contextWindow)) {
        state.context.window = data.contextWindow;
        maxTokensInput.max = data.contextWindow;
        if (state.settings.max_tokens > data.contextWindow) {
          state.settings.max_tokens = data.contextWindow;
          maxTokensInput.value = data.contextWindow;
        }
      }
      updateBudget();
    } catch {
      statusDot.className = 'w-2 h-2 rounded-full bg-red-500';
      statusText.textContent = 'server unreachable';
    }
  }

  // ----------------------------------------- model lifecycle status badge
  // Header badge + dropdown driven by GET /api/models/status. Lifecycle
  // states: ready (green), loading (amber spinner: warm-up or prompt
  // prefill / cold start), unloaded (gray: weights not in memory),
  // error (red). Polled alongside checkHealth and refreshed after sends,
  // warm-ups and ejects.
  state.modelStatus = null; // last active-model status entry
  state.modelOp = null;     // 'warmup' | 'eject' while an op is in flight

  function badgeSpec(s) {
    if (!s) return { dot: 'bg-gray-400', label: 'checking…', spinner: false, pulse: false };
    if (s.lifecycle === 'loading') {
      return { dot: 'bg-amber-400', label: `loading${s.phase ? ` · ${s.phase}` : ''}`, spinner: true, pulse: false };
    }
    if (s.lifecycle === 'ready') {
      return { dot: 'bg-emerald-500', label: s.busy ? 'generating…' : 'ready', spinner: false, pulse: s.busy };
    }
    if (s.lifecycle === 'unloaded') {
      return { dot: 'bg-gray-400', label: s.online ? 'unloaded' : 'offline', spinner: false, pulse: false };
    }
    if (s.lifecycle === 'error') {
      return { dot: 'bg-red-500', label: 'error', spinner: false, pulse: false };
    }
    return { dot: 'bg-gray-400', label: 'idle', spinner: false, pulse: false };
  }

  function shortModelName(s) {
    const full = (s && s.name) || (s && s.id) || '';
    const parts = full.split(/\s+/).filter(Boolean);
    return parts.slice(0, 2).join(' ') || full;
  }

  function memoryLine(s) {
    if (!s || !s.memory) return s && s.provider === 'local' ? 'memory footprint unknown' : '';
    const parts = [];
    if (Number.isFinite(s.memory.modelMiB) && s.memory.modelMiB > 0) parts.push(`≈ ${s.memory.modelMiB} MiB weights`);
    if (Number.isFinite(s.memory.ctxTokens) && s.memory.ctxTokens > 0) parts.push(`ctx ${Math.round(s.memory.ctxTokens).toLocaleString()} tokens`);
    if (Number.isFinite(s.memory.lastPromptTokens) && s.memory.lastPromptTokens > 0) parts.push(`last prompt ${Math.round(s.memory.lastPromptTokens).toLocaleString()} tokens`);
    if (Number.isFinite(s.memory.slots) && s.memory.slots > 0) parts.push(`${s.memory.slots} slot${s.memory.slots === 1 ? '' : 's'}`);
    return parts.join(' · ');
  }

  function fmtSince(iso) {
    if (!iso) return '';
    const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    return s < 5 ? 'just now' : s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
  }

  function renderModelStatus(s) {
    state.modelStatus = s;
    const spec = badgeSpec(s);
    // Dot → animated spinner while loading (cold start / warm-up).
    statusDot.className = spec.spinner
      ? 'status-spinner'
      : `w-2 h-2 rounded-full ${spec.dot}${spec.pulse ? ' status-pulse' : ''}`;
    statusText.textContent = s ? `${shortModelName(s)} · ${spec.label}` : 'checking…';
    const mem = memoryLine(s);
    statusPill.title = s
      ? `${s.name} — ${spec.label}${(s.detail ? ' · ' + s.detail : '')}${mem ? ' · ' + mem : ''}`
      : 'Model lifecycle status — click for warm-up / eject';
  }

  function renderModelMenu(s) {
    state.modelStatus = s;
    if (!s) {
      msmName.textContent = '—';
      msmPhase.textContent = '';
      msmDetail.textContent = 'No active model.';
      msmMemory.textContent = '';
      msmWarmupBtn.disabled = msmEjectBtn.disabled = true;
      return;
    }
    const spec = badgeSpec(s);
    msmDot.className = spec.spinner
      ? 'status-spinner'
      : `w-2.5 h-2.5 rounded-full ${spec.dot}${spec.pulse ? ' status-pulse' : ''}`;
    msmName.textContent = s.name;
    msmPhase.textContent = spec.label;
    msmDetail.textContent = [
      s.detail,
      s.serverModel ? `loaded: ${s.serverModel}` : '',
      s.since ? `updated ${fmtSince(s.since)}` : '',
    ].filter(Boolean).join(' · ');
    msmMemory.textContent = s.provider === 'local' ? memoryLine(s) : 'remote endpoint — memory managed provider-side';
    const remote = s.provider !== 'local';
    const busyOp = !!state.modelOp;
    msmWarmupBtn.disabled = busyOp || remote || s.lifecycle === 'loading';
    msmWarmupBtn.textContent = state.modelOp === 'warmup' ? 'Warming…' : 'Warm-up';
    msmWarmupBtn.title = remote
      ? 'Remote endpoints have no local weights to pre-load'
      : s.lifecycle === 'loading'
        ? 'A load is already in progress'
        : 'Pre-load the model so the first prompt is instant';
    msmEjectBtn.disabled = busyOp || remote || s.lifecycle === 'loading' || s.lifecycle === 'unloaded';
    msmEjectBtn.textContent = state.modelOp === 'eject' ? 'Ejecting…' : 'Eject';
    msmEjectBtn.title = remote
      ? 'Remote endpoints have no local weights to free'
      : s.lifecycle === 'unloaded'
        ? (s.online ? 'No model is loaded in memory' : 'Server not reachable — nothing loaded')
        : 'Free the model weights from memory';
  }

  async function refreshModelStatus() {
    try {
      const res = await fetch('/api/models/status');
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'could not load model status');
      const list = data.models || [];
      const active = list.find((m) => m.id === data.active) || list[0] || null;
      renderModelStatus(active);
      renderModelMenu(active);
    } catch {
      statusDot.className = 'w-2 h-2 rounded-full bg-red-500';
      statusText.textContent = 'server unreachable';
      if (!state.modelStatus) msmName.textContent = '—';
    }
  }

  function setModelMenu(open) {
    modelStatusMenu.classList.toggle('hidden', !open);
  }

  function appToast(msg, { error = false } = {}) {
    let toast = document.getElementById('skillToast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'skillToast';
      toast.className = 'skill-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = (error ? '⚠️ ' : '✓ ') + msg;
    toast.classList.add('show');
    clearTimeout(appToast._t);
    appToast._t = setTimeout(() => toast.classList.remove('show'), 4000);
  }

  async function runModelOp(kind) {
    const s = state.modelStatus;
    if (!s || state.modelOp) return;
    const url = kind === 'warmup' ? '/api/models/warmup' : '/api/models/eject';
    state.modelOp = kind;
    renderModelMenu(s);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: s.id }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `${kind} failed`);
      if (kind === 'warmup') {
        if (data.already) appToast('Warm-up already in progress.');
        else appToast(`${data.detail || 'model warm'} — first prompt will be instant.`);
      } else {
        if (data.unloaded) appToast('Model ejected — weights freed from memory.');
        else if (data.degraded) appToast(`${data.detail}`, { error: true });
        else appToast('Eject complete.');
      }
    } catch (err) {
      appToast(err.message, { error: true });
    } finally {
      state.modelOp = null;
      renderModelMenu(state.modelStatus);
      refreshModelStatus();
    }
  }

  statusPill.addEventListener('click', (e) => {
    e.stopPropagation();
    setModelMenu(modelStatusMenu.classList.contains('hidden'));
  });
  modelStatusMenu.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => setModelMenu(false));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setModelMenu(false); });
  msmWarmupBtn.addEventListener('click', () => runModelOp('warmup'));
  msmEjectBtn.addEventListener('click', () => runModelOp('eject'));
  msmManageBtn.addEventListener('click', () => {
    setModelMenu(false);
    showView('models');
    closeSidebar();
  });

  // ------------------------------------------- system resource monitor
  // Header RAM + CPU rings driven by GET /api/system/metrics (os-module
  // host stats, 5s poll). Rings sweep smoothly via CSS stroke-dashoffset
  // transition; tooltips carry the raw numbers (GB used, cores, loadavg).
  const RING_C = 97.39; // circumference of the 36-viewBox r=15.5 rings
  const RAM_BASE = ['text-blue-500', 'dark:text-blue-400'];
  const RAM_WARN = ['text-amber-500', 'dark:text-amber-400'];
  const RAM_CRIT = ['text-red-500', 'dark:text-red-400'];
  const CPU_BASE = ['text-violet-500', 'dark:text-violet-400'];
  const CPU_WARN = ['text-amber-500', 'dark:text-amber-400'];
  const CPU_CRIT = ['text-red-500', 'dark:text-red-400'];

  function ringOffset(pct) {
    const p = Math.max(0, Math.min(100, Number(pct) || 0));
    return Math.round(RING_C * (1 - p / 100) * 100) / 100;
  }

  // Apply a callback to every element of a NodeList (metrics pills exist in
  // both the header and the mobile compose toolbar).
  function forEachEl(list, fn) {
    if (list) list.forEach(fn);
  }

  function applyRingColor(ring, pct, base, warn, crit) {
    const p = Number(pct) || 0;
    const chosen = p >= 95 ? crit : p >= 85 ? warn : base;
    for (const set of [base, warn, crit]) {
      for (const cls of set) ring.classList.remove(cls);
    }
    ring.classList.add(...chosen);
  }

  async function refreshSysMetrics() {
    try {
      const res = await fetch('/api/system/metrics');
      const d = await res.json();
      if (!res.ok || !d.ok) throw new Error(d.error || 'could not load system metrics');
      const ram = d.ram || {};
      const cpu = d.cpu || {};
      const ramP = Math.round(Number(ram.percent) || 0);
      const cpuP = Math.round(Number(cpu.percent) || 0);
      forEachEl(ramPcts, (el) => { el.textContent = `${ramP}%`; });
      forEachEl(cpuPcts, (el) => { el.textContent = `${cpuP}%`; });
      forEachEl(ramRings, (el) => {
        el.style.strokeDashoffset = ringOffset(ramP);
        applyRingColor(el, ramP, RAM_BASE, RAM_WARN, RAM_CRIT);
      });
      forEachEl(cpuRings, (el) => {
        el.style.strokeDashoffset = ringOffset(cpuP);
        applyRingColor(el, cpuP, CPU_BASE, CPU_WARN, CPU_CRIT);
      });
      const gb = (b) => (Number(b) / 1073741824).toFixed(1);
      let ramTitle = `RAM ${gb(ram.usedBytes)} / ${gb(ram.totalBytes)} GB used (${ramP}%)`;
      if (ram.scope === 'container') ramTitle += ` · container (cgroup ${ram.cgroup || '?'}${ram.limitSet ? '' : ', no limit'})`;
      if (Number.isFinite(ram.buffCacheBytes) && ram.buffCacheBytes > 0) {
        ramTitle += ` · cache ${gb(ram.buffCacheBytes)} GB`;
        if (Number.isFinite(ram.percentAvail)) ramTitle += ` · w/o cache ${Math.round(ram.percentAvail)}%`;
      }
      forEachEl(ramPills, (el) => { el.title = ramTitle; });
      let cpuTitle = `CPU ${cpuP}% on ${Number(cpu.cores) || '?'} cores`;
      if (cpu.quotaCores) cpuTitle += ` (quota ${Number(cpu.quotaCores)})`;
      if (cpu.scope === 'container') cpuTitle += ` · container (cgroup ${cpu.cgroup || '?'})`;
      if (cpu.estimate) cpuTitle += ' (estimate)';
      if (Array.isArray(cpu.loadavg)) {
        cpuTitle += ` · load ${cpu.loadavg.map((n) => Number(n).toFixed(2)).join(' / ')}`;
      }
      if (Number.isFinite(Number(d.uptimeSec))) {
        const up = Math.max(0, Math.round(Number(d.uptimeSec) / 60));
        cpuTitle += ` · up ${up >= 60 ? `${Math.floor(up / 60)}h ${up % 60}m` : `${up}m`}`;
      }
      forEachEl(cpuPills, (el) => { el.title = cpuTitle; });
    } catch {
      forEachEl(ramPcts, (el) => { el.textContent = '—'; });
      forEachEl(cpuPcts, (el) => { el.textContent = '—'; });
      forEachEl(ramRings, (el) => { el.style.strokeDashoffset = RING_C; });
      forEachEl(cpuRings, (el) => { el.style.strokeDashoffset = RING_C; });
      forEachEl(ramPills, (el) => { el.title = 'system metrics unavailable'; });
      forEachEl(cpuPills, (el) => { el.title = 'system metrics unavailable'; });
    }
  }

  // ------------------------------------------------------------- automations view
  const AUTO_ICON = `<svg class="fs-ic" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24">
      <circle cx="12" cy="12" r="9" />
      <path stroke-linecap="round" stroke-linejoin="round" d="M12 7v5l3 2" /></svg>`;

  const openLogs = new Set(); // automation ids with the log block expanded

  async function loadAutomations() {
    automationsListEl.innerHTML = '<div class="fe-muted">Loading automations…</div>';
    let data;
    try {
      const res = await fetch('/api/automations');
      data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not load automations');
    } catch (err) {
      automationsListEl.innerHTML = `<div class="fe-muted fs-error">⚠️ ${escapeHtml(err.message)}</div>`;
      return;
    }
    autoPaused = data.paused === true;
    renderAutomations(data.automations);
    applyAutoPauseUI();
  }

  // Global scheduler pause: one switch stops EVERY scheduled run (manual
  // "Run now" still works). Per-item switches are inert while paused.
  let autoPaused = false;
  function applyAutoPauseUI() {
    automationsListEl.classList.toggle('auto-list-paused', autoPaused);
    if (!autoPauseToggle) return;
    autoPauseToggle.checked = autoPaused;
    for (const input of automationsListEl.querySelectorAll('[data-auto-toggle]')) {
      input.disabled = autoPaused;
    }
    if (autoPauseHint) {
      autoPauseHint.textContent = autoPaused
        ? 'All automations are paused — the scheduler is stopped. Manual "Run now" still works; toggle this off to resume the schedule.'
        : 'Stops the scheduler — nothing runs on schedule. Manual "Run now" still works; per-item switches take effect again once unpaused.';
    }
  }
  if (autoPauseToggle) {
    autoPauseToggle.addEventListener('change', async (e) => {
      const paused = e.target.checked;
      try {
        const res = await fetch('/api/automations/pause', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paused }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || 'Could not update automation pause state');
        autoPaused = data.paused === true;
        loadAutomations();
      } catch (err) {
        e.target.checked = !paused; // revert
        autoToast(err.message);
      }
    });
  }

  function fmtWhen(iso, { prefix = false } = {}) {
    if (!iso) return '—';
    const t = new Date(iso).getTime();
    const diff = t - Date.now();
    const abs = Math.abs(diff);
    let rel;
    if (abs < 60000) rel = 'just now';
    else if (abs < 3600000) rel = `${Math.round(abs / 60000)} min`;
    else if (abs < 86400000) rel = `${Math.round(abs / 3600000)} h`;
    else rel = new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    if (prefix) return diff >= 0 ? `in ${rel}` : `${rel} ago`;
    return rel;
  }

  function scheduleLabel(s) {
    if (!s) return '—';
    if (s.type === 'interval') return `every ${Number(s.intervalMinutes) || 1} min`;
    return `cron ${escapeHtml(s.cron || '')}`;
  }

  function renderAutomations(list) {
    automationsListEl.innerHTML = '';
    if (!list.length) {
      automationsListEl.innerHTML =
        '<div class="fe-muted">No automations yet. Click "New automation" to schedule a script, skill, or LLM task.</div>';
      return;
    }
    for (const a of list) {
      const card = document.createElement('div');
      card.className = 'auto-card' + (a.enabled === false ? ' disabled' : '');
      card.setAttribute('data-auto', a.id);
      const act = a.action || {};
      const actLabel =
        act.type === 'script' ? `script · ${escapeHtml(act.script || '')}` :
        act.type === 'skill' ? `skill · ${escapeHtml(act.skill || '')}` :
        act.type === 'prompt' ? 'LLM prompt task' : 'unknown action';
      const statusBadge =
        a.lastStatus === 'success' ? '<span class="auto-status ok">success</span>' :
        a.lastStatus === 'error' ? '<span class="auto-status err">error</span>' : '<span class="auto-status">never run</span>';

      card.innerHTML = `
        <div class="auto-row">
          <span class="auto-ic">${AUTO_ICON}</span>
          <div class="model-main">
            <div class="model-name">
              ${escapeHtml(a.name)}
              <span class="auto-badge ${a.enabled === false ? 'off' : 'on'}">${a.enabled === false ? 'paused' : 'active'}</span>
            </div>
            <div class="model-desc">${escapeHtml(a.description || actLabel)}</div>
            <div class="model-grid">
              <div class="model-cell">
                <span class="model-cell-label">schedule</span>
                <span class="model-cell-value">${scheduleLabel(a.schedule)}</span>
              </div>
              <div class="model-cell">
                <span class="model-cell-label">action</span>
                <span class="model-cell-value" title="${escapeHtml(actLabel)}">${actLabel}</span>
              </div>
              <div class="model-cell">
                <span class="model-cell-label">next run</span>
                <span class="model-cell-value">${a.enabled === false ? 'paused' : (a.nextRunAt ? 'in ' + fmtWhen(a.nextRunAt) : '—')}</span>
              </div>
              <div class="model-cell">
                <span class="model-cell-label">last run</span>
                <span class="model-cell-value">${fmtWhen(a.lastRunAt)} ${statusBadge}</span>
              </div>
            </div>
            ${a.lastSummary ? `<div class="auto-summary" title="${escapeHtml(a.lastSummary)}">${escapeHtml(a.lastSummary)}</div>` : ''}
            <div class="auto-logs${openLogs.has(a.id) ? '' : ' hidden'}" data-logs>
              ${renderAutoLogs(a.logs)}
            </div>
          </div>
          <div class="auto-actions">
            <button class="auto-run" data-run="${escapeHtml(a.id)}" title="Run now">▶ Run now</button>
            <button class="auto-edit" data-edit="${escapeHtml(a.id)}" title="Edit ${escapeHtml(a.name)}">Edit</button>
            <span class="auto-del-wrap">
              <button class="auto-del" data-del="${escapeHtml(a.id)}" title="Delete ${escapeHtml(a.name)}">${TRASH_ICON}</button>
              <span class="auto-confirm hidden" data-confirm>
                <button class="skill-danger" data-confirm-del="${escapeHtml(a.id)}">Delete</button>
                <button class="skill-cancel" data-cancel-del>Cancel</button>
              </span>
            </span>
            <label class="switch" title="${a.enabled === false ? 'Enable' : 'Pause'} ${escapeHtml(a.name)}">
              <input type="checkbox" data-auto-toggle="${escapeHtml(a.id)}" ${a.enabled === false ? '' : 'checked'} />
              <span class="slider"></span>
            </label>
            <button class="auto-logs-toggle${openLogs.has(a.id) ? ' open' : ''}" data-logs-toggle="${escapeHtml(a.id)}"
              title="Execution log">log${a.logs.length ? ` (${a.logs.length})` : ''}</button>
          </div>
        </div>`;

      card.querySelector('[data-auto-toggle]').addEventListener('change', (e) =>
        setAutoEnabled(a.id, e.target.checked, card));
      card.querySelector('[data-run]').addEventListener('click', () => runAutomation(a.id));
      card.querySelector('[data-edit]').addEventListener('click', () => openAutoModal(a.id));
      card.querySelector('[data-logs-toggle]').addEventListener('click', () => {
        const block = card.querySelector('[data-logs]');
        block.classList.toggle('hidden');
        card.querySelector('[data-logs-toggle]').classList.toggle('open', !block.classList.contains('hidden'));
        if (block.classList.contains('hidden')) openLogs.delete(a.id);
        else openLogs.add(a.id);
      });
      const delBtn = card.querySelector('[data-del]');
      const confirmEl = card.querySelector('[data-confirm]');
      delBtn.addEventListener('click', () => {
        const show = confirmEl.classList.contains('hidden');
        confirmEl.classList.toggle('hidden', !show);
      });
      card.querySelector('[data-cancel-del]').addEventListener('click', () => confirmEl.classList.add('hidden'));
      card.querySelector('[data-confirm-del]').addEventListener('click', () => deleteAutomation(a.id, card));
      automationsListEl.appendChild(card);
    }
  }

  function renderAutoLogs(logs) {
    if (!logs || !logs.length) return '<div class="auto-log-empty">No runs recorded yet — trigger one with Run now.</div>';
    return logs
      .map(
        (l) =>
          `<div class="auto-log-line ${l.status === 'success' ? 'ok' : 'err'}">
            <span class="auto-log-time">${fmtWhen(l.at)}</span>
            <span class="auto-log-status">${l.status === 'success' ? '✓' : '✗'}</span>
            <span class="auto-log-summary">${escapeHtml(l.summary || '')}</span>
            ${l.detail ? `<span class="auto-log-detail">${escapeHtml(l.detail)}</span>` : ''}
          </div>`
      )
      .join('');
  }

  async function setAutoEnabled(id, enabled, card) {
    try {
      const res = await fetch(`/api/automations/${encodeURIComponent(id)}/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not update automation');
      loadAutomations();
    } catch (err) {
      const input = card.querySelector('[data-auto-toggle]');
      input.checked = !enabled; // revert optimistic toggle
      autoToast(err.message);
    }
  }

  async function runAutomation(id) {
    try {
      const res = await fetch(`/api/automations/${encodeURIComponent(id)}/run`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not start run');
      autoToast('▶ Run started — result lands in the log.');
      loadAutomations();
    } catch (err) {
      autoToast(err.message);
    }
  }

  async function deleteAutomation(id, card) {
    card.classList.add('deleting');
    try {
      const res = await fetch(`/api/automations/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not delete automation');
      openLogs.delete(id);
      card.remove();
    } catch (err) {
      card.classList.remove('deleting');
      autoToast(err.message);
    }
  }

  function autoToast(msg) {
    let toast = document.getElementById('skillToast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'skillToast';
      toast.className = 'skill-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = '⚠️ ' + msg;
    toast.classList.add('show');
    clearTimeout(autoToast._t);
    autoToast._t = setTimeout(() => toast.classList.remove('show'), 3200);
  }

  // ------------------------------------------------------- automation editor modal
  function syncAutoModalFields() {
    const sched = autoScheduleType.value;
    document.querySelectorAll('#automationForm [data-sched]').forEach((el) =>
      el.classList.toggle('hidden', el.dataset.sched !== sched));
    const act = autoActionType.value;
    document.querySelectorAll('#automationForm [data-act]').forEach((el) =>
      el.classList.toggle('hidden', el.dataset.act !== act));
    document.querySelectorAll('#automationForm [data-args]').forEach((el) =>
      el.classList.toggle('hidden', !(act === 'script' || act === 'skill')));
  }

  function loadSkillOptions(preselect) {
    return fetch('/api/skills')
      .then((r) => r.json())
      .then((data) => {
        autoSkill.innerHTML = '';
        const skills = Array.isArray(data.skills) ? data.skills : [];
        if (!skills.length) {
          autoSkill.innerHTML =
            '<option value="">No skills installed — use a script or prompt task instead</option>';
          return;
        }
        for (const s of skills) {
          const opt = document.createElement('option');
          opt.value = s.name;
          opt.textContent = s.name + (s.description ? ` — ${s.description}` : '');
          autoSkill.appendChild(opt);
        }
        if (preselect && [...autoSkill.options].some((o) => o.value === preselect)) {
          autoSkill.value = preselect;
        }
        autoActionType.value = skills.length ? autoActionType.value : 'script';
        syncAutoModalFields();
      })
      .catch(() => { /* options stay empty; submit will surface the error */ });
  }

  function resetAutoForm() {
    autoForm.reset();
    autoFormError.classList.add('hidden');
    autoIntervalMin.value = '30';
    autoMaxTokens.value = '512';
  }

  function openAutoModal(id) {
    resetAutoForm();
    loadSkillOptions();
    if (id) {
      fetch(`/api/automations/${encodeURIComponent(id)}`)
        .then((r) => r.json())
        .then((data) => {
          if (!data.ok) throw new Error(data.error || 'Could not load automation');
          const a = data.automation;
          autoModalTitle.textContent = 'Edit automation';
          autoId.value = a.id;
          autoName.value = a.name;
          autoDesc.value = a.description || '';
          autoScheduleType.value = a.schedule?.type === 'cron' ? 'cron' : 'interval';
          if (a.schedule?.type === 'cron') autoCron.value = a.schedule.cron || '';
          else autoIntervalMin.value = a.schedule?.intervalMinutes || 30;
          const act = a.action || {};
          autoActionType.value = act.type || 'script';
          autoScript.value = act.script || '';
          autoMaxTokens.value = act.maxTokens || 512;
          syncAutoModalFields();
          loadSkillOptions(act.type === 'skill' ? act.skill : null);
        })
        .catch((err) => { autoToast(err.message); return; });
    } else {
      autoModalTitle.textContent = 'New automation';
      autoId.value = '';
      autoName.value = '';
    }
    syncAutoModalFields();
    autoModalEl.classList.remove('hidden');
    autoName.focus();
  }

  function closeAutoModal() {
    autoModalEl.classList.add('hidden');
  }

  autoForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    autoFormError.classList.add('hidden');
    const isEdit = !!autoId.value;
    const actType = autoActionType.value;
    const args = autoArgs.value.trim() ? autoArgs.value.trim().split(/\s+/) : [];
    const body = {
      name: autoName.value.trim(),
      description: autoDesc.value.trim(),
      schedule:
        autoScheduleType.value === 'cron'
          ? { type: 'cron', cron: autoCron.value.trim() }
          : { type: 'interval', intervalMinutes: parseInt(autoIntervalMin.value, 10) || 30 },
    };
    if (actType === 'script') body.action = { type: 'script', script: autoScript.value.trim(), args };
    else if (actType === 'skill') body.action = { type: 'skill', skill: autoSkill.value, args };
    else body.action = { type: 'prompt', prompt: autoPrompt.value.trim(), maxTokens: parseInt(autoMaxTokens.value, 10) || 512 };

    const url = isEdit ? `/api/automations/${encodeURIComponent(autoId.value)}` : '/api/automations';
    const method = isEdit ? 'PUT' : 'POST';
    try {
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        const msg = data.error || (data.errors ? data.errors.join('; ') : 'Could not save automation');
        throw new Error(msg);
      }
      closeAutoModal();
      loadAutomations();
    } catch (err) {
      autoFormError.textContent = '⚠️ ' + err.message;
      autoFormError.classList.remove('hidden');
    }
  });

  automationsBtn.addEventListener('click', () => { showView('automations'); closeSidebar(); });
  automationsBackChat.addEventListener('click', () => showView('chat'));
  automationsRefresh.addEventListener('click', () => loadAutomations());
  automationsAddBtn.addEventListener('click', () => openAutoModal(null));
  autoScheduleType.addEventListener('change', syncAutoModalFields);
  autoActionType.addEventListener('change', syncAutoModalFields);
  $('#automationModalClose').addEventListener('click', closeAutoModal);
  $('#automationFormCancel').addEventListener('click', closeAutoModal);
  autoModalEl.addEventListener('click', (e) => { if (e.target === autoModalEl) closeAutoModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !autoModalEl.classList.contains('hidden')) closeAutoModal();
  });

  // ------------------------------------------------------------- library view
  const MAX_UPLOAD_BYTES = 50 * 1048576; // mirror of LIBRARY_MAX_UPLOAD_MB (server default)

  function fileIcon(f) {
    const mime = String((f && f.mime) || '');
    const name = String((f && f.name) || '').toLowerCase();
    if (mime.startsWith('image/')) return '🖼';
    if (mime.startsWith('audio/')) return '🎵';
    if (mime.startsWith('video/')) return '🎬';
    if (mime === 'application/pdf' || name.endsWith('.pdf')) return '📕';
    if (/(zip|gzip|tar|x-tar|rar|7z)/.test(mime)) return '📦';
    if (/(json|javascript|python|yaml|sql|xml|text)/.test(mime)) return '📄';
    return '📄';
  }

  async function loadLibrary() {
    libraryListEl.innerHTML = '<div class="fe-muted">Loading library…</div>';
    let data;
    try {
      const res = await fetch('/api/library');
      data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not load library');
    } catch (err) {
      libraryListEl.innerHTML = `<div class="fe-muted fs-error">⚠️ ${escapeHtml(err.message)}</div>`;
      return;
    }
    renderLibrary(data.files);
  }

  function renderLibrary(files) {
    libraryListEl.innerHTML = '';
    if (!files.length) {
      libraryListEl.innerHTML =
        '<div class="fe-muted">Library is empty. Click "Upload" to add documents, code, or assets — then attach them to chats with the paperclip.</div>';
      return;
    }
    for (const f of files) {
      const tile = document.createElement('div');
      tile.className = 'lib-tile';
      tile.setAttribute('data-lib', f.id);
      tile.innerHTML = `
        <div class="lib-tile-top">
          <span class="lib-tile-icon" title="${escapeHtml(f.mime)}">${fileIcon(f)}</span>
        </div>
        <div class="lib-tile-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</div>
        ${f.description ? `<div class="lib-tile-desc" title="${escapeHtml(f.description)}">${escapeHtml(f.description)}</div>` : ''}
        <div class="lib-tile-meta">
          <span class="lib-tile-type">${escapeHtml((f.mime || 'file').split('/').pop() || 'file')}</span>
          <span class="lib-tile-size">${formatBytes(f.size)}</span>
        </div>
        <div class="lib-tile-actions">
          <button class="lib-view" data-view="${escapeHtml(f.id)}" title="Preview ${escapeHtml(f.name)}">View</button>
          <button class="lib-attach" data-attach="${escapeHtml(f.id)}" title="Attach to next chat message">Attach</button>
          <a class="lib-dl" href="/api/library/${encodeURIComponent(f.id)}/content" download="${escapeHtml(f.name)}" title="Download ${escapeHtml(f.name)}" aria-label="Download ${escapeHtml(f.name)}">⬇</a>
          <span class="auto-del-wrap">
            <button class="auto-del lib-del" data-del="${escapeHtml(f.id)}" title="Delete ${escapeHtml(f.name)}">${TRASH_ICON}</button>
            <span class="auto-confirm hidden" data-confirm>
              <button class="skill-danger" data-confirm-del="${escapeHtml(f.id)}">Delete</button>
              <button class="skill-cancel" data-cancel-del>Cancel</button>
            </span>
          </span>
        </div>`;
      tile.querySelector('[data-view]').addEventListener('click', () => openLibView(f));
      tile.querySelector('[data-attach]').addEventListener('click', () => attachFile(f));
      const delBtn = tile.querySelector('[data-del]');
      const confirmEl = tile.querySelector('[data-confirm]');
      // Confirm state is driven by a `confirming` class on the tile: the CSS
      // hides the regular action buttons and lets the confirm row take over
      // the action bar (no absolute positioning, nothing to collide with).
      const setConfirming = (on) => {
        confirmEl.classList.toggle('hidden', !on);
        tile.classList.toggle('confirming', on);
        delBtn.classList.toggle('danger', on);
      };
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        setConfirming(confirmEl.classList.contains('hidden'));
      });
      tile.querySelector('[data-cancel-del]').addEventListener('click', (e) => {
        e.stopPropagation();
        setConfirming(false);
      });
      tile.querySelector('[data-confirm-del]').addEventListener('click', (e) => {
        e.stopPropagation();
        deleteLibraryFile(f.id, tile);
      });
      libraryListEl.appendChild(tile);
    }
  }

  async function deleteLibraryFile(id, card) {
    card.classList.add('deleting');
    try {
      const res = await fetch(`/api/library/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not delete file');
      removeAttachment(id);
      card.remove();
    } catch (err) {
      card.classList.remove('deleting');
      libraryToast(err.message);
    }
  }

  async function openLibView(f) {
    libViewTitle.textContent = f.name;
    libViewMeta.textContent = `${formatBytes(f.size)} · ${f.mime} · added ${new Date(f.updatedAt).toLocaleString()}`;
    libViewDownload.href = `/api/library/${encodeURIComponent(f.id)}/content`;
    libViewDownload.setAttribute('download', f.name);
    libViewBody.innerHTML = '<div class="fe-muted">Loading…</div>';
    libViewModalEl.classList.remove('hidden');

    const mime = String(f.mime || '');
    const url = `/api/library/${encodeURIComponent(f.id)}/content`;
    try {
      if (mime.startsWith('image/')) {
        const img = document.createElement('img');
        img.src = url;
        img.className = 'lib-preview-img';
        img.alt = f.name;
        libViewBody.innerHTML = '';
        libViewBody.appendChild(img);
        return;
      }
      const res = await fetch(url);
      if (!res.ok) throw new Error('Could not load file content');
      const text = await res.text();
      const pre = document.createElement('pre');
      pre.className = 'fe-fileview';
      const code = document.createElement('code');
      code.textContent = text;
      if (typeof hljs !== 'undefined') { try { hljs.highlightElement(code); } catch { /* plain */ } }
      pre.appendChild(code);
      libViewBody.innerHTML = '';
      libViewBody.appendChild(pre);
    } catch (err) {
      libViewBody.innerHTML = `<div class="fe-muted fs-error">⚠️ ${escapeHtml(err.message)} — use Download instead.</div>`;
    }
  }

  function closeLibViewModal() {
    libViewModalEl.classList.add('hidden');
    libViewBody.innerHTML = '';
  }

  // Upload File objects to the Library. attach=true also queues them for chat.
  async function uploadLibraryFiles(fileList, { attach = false } = {}) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const ok = [];
    const errors = [];
    for (const file of files) {
      if (file.size > MAX_UPLOAD_BYTES) {
        errors.push(`${file.name} (over 50 MB limit)`);
        continue;
      }
      try {
        const res = await fetch('/api/library/upload?name=' + encodeURIComponent(file.name), {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream', 'X-File-Type': file.type || '' },
          body: file,
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
        ok.push(data.file);
      } catch (err) {
        errors.push(`${file.name}: ${err.message}`);
      }
    }
    if (ok.length) {
      if (attach) {
        for (const f of ok) attachFile(f, { silent: true });
      }
      if (state.view === 'library') loadLibrary();
      libraryToast(ok.length + ' file(s) uploaded to the Library.');
    }
    if (errors.length) libraryToast('Some uploads failed: ' + errors.join('; '));
    return ok;
  }

  // ------------------------------------------------------- chat attachments
  function hasAttachment(id) {
    return state.attachments.some((a) => a.id === id);
  }

  function attachFile(f, { silent = false } = {}) {
    if (!f || !f.id) return;
    if (hasAttachment(f.id)) {
      if (!silent) libraryToast('Already attached.');
      return;
    }
    state.attachments.push({ id: f.id, name: f.name, size: f.size });
    renderChips();
    attachPopover.classList.add('hidden');
    if (!silent) {
      libraryToast(`Attached ${f.name} — it will be sent with your next message.`);
      if (state.view !== 'chat') showView('chat');
    }
  }

  function removeAttachment(id) {
    state.attachments = state.attachments.filter((a) => a.id !== id);
    renderChips();
  }

  function renderChips() {
    const list = state.attachments;
    attachChipsEl.classList.toggle('hidden', !list.length);
    attachChipsEl.innerHTML = '';
    for (const a of list) {
      const chip = document.createElement('span');
      chip.className = 'attach-chip';
      chip.title = `${a.name} · ${formatBytes(a.size)}`;
      chip.innerHTML = `📎 <span class="chip-name">${escapeHtml(a.name)}</span>`;
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'chip-x';
      x.textContent = '✕';
      x.title = 'Remove attachment';
      x.addEventListener('click', () => removeAttachment(a.id));
      chip.appendChild(x);
      attachChipsEl.appendChild(chip);
    }
  }

  // Paperclip popover — list library files, click to attach, or upload new.
  async function openAttachPopover() {
    attachListEl.innerHTML = '<div class="fe-muted">Loading library…</div>';
    try {
      const res = await fetch('/api/library');
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not load library');
      const files = data.files || [];
      if (!files.length) {
        attachListEl.innerHTML =
          '<div class="fe-muted">Library is empty — use "Upload new…" to add a file.</div>';
        return;
      }
      attachListEl.innerHTML = '';
      for (const f of files) {
        const row = document.createElement('div');
        row.className = 'attach-row' + (hasAttachment(f.id) ? ' attached' : '');
        row.title = hasAttachment(f.id) ? 'Already attached' : `Attach ${f.name}`;
        row.innerHTML =
          `<span class="att-ic">${fileIcon(f)}</span>` +
          `<span class="att-name">${escapeHtml(f.name)}</span>` +
          `<span class="att-meta">${formatBytes(f.size)}${hasAttachment(f.id) ? ' · ✓' : ''}</span>`;
        if (!hasAttachment(f.id)) {
          row.addEventListener('click', () => attachFile(f));
        } else {
          row.addEventListener('click', () => { removeAttachment(f.id); renderAttachList(); });
        }
        attachListEl.appendChild(row);
      }
    } catch (err) {
      attachListEl.innerHTML = `<div class="fe-muted fs-error">⚠️ ${escapeHtml(err.message)}</div>`;
    }
  }

  function renderAttachList() {
    if (!attachPopover.classList.contains('hidden')) openAttachPopover();
  }

  function libraryToast(msg) {
    let toast = document.getElementById('skillToast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'skillToast';
      toast.className = 'skill-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = '⚠️ ' + msg;
    toast.classList.add('show');
    clearTimeout(libraryToast._t);
    libraryToast._t = setTimeout(() => toast.classList.remove('show'), 3200);
  }

  // ------------------------------------------------------ library / attach wiring
  libraryBtn.addEventListener('click', () => { showView('library'); closeSidebar(); });
  libraryBackChat.addEventListener('click', () => showView('chat'));
  libraryRefresh.addEventListener('click', () => loadLibrary());
  libraryUploadBtn.addEventListener('click', () => libraryFileInput.click());
  libraryFileInput.addEventListener('change', () => {
    uploadLibraryFiles(libraryFileInput.files, { attach: false });
    libraryFileInput.value = '';
  });

  attachBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const willOpen = attachPopover.classList.contains('hidden');
    closePopovers();
    if (willOpen) {
      attachPopover.classList.remove('hidden');
      openAttachPopover();
    }
  });
  attachUploadBtn.addEventListener('click', () => attachFileInput.click());
  attachFileInput.addEventListener('change', () => {
    uploadLibraryFiles(attachFileInput.files, { attach: true });
    attachFileInput.value = '';
  });
  attachPopover.addEventListener('click', (e) => e.stopPropagation());
  $('#libViewClose').addEventListener('click', closeLibViewModal);
  $('#libViewCloseBtn').addEventListener('click', closeLibViewModal);
  libViewModalEl.addEventListener('click', (e) => { if (e.target === libViewModalEl) closeLibViewModal(); });

  // ------------------------------------------------------------- channels view
  async function loadChannels() {
    chanTestResult.textContent = '';
    try {
      const res = await fetch('/api/channels');
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not load channels');
      renderChannels(data.channels || []);
    } catch (err) {
      chanMeta.innerHTML = `<div class="fe-muted fs-error">⚠️ ${escapeHtml(err.message)}</div>`;
    }
  }

  function renderChannels(channels) {
    const tg = channels.find((c) => c && c.type === 'telegram');
    if (!tg) {
      channelsListEl.innerHTML = '<div class="fe-muted">No channels configured yet.</div>';
      return;
    }
    // status badge
    let badge = 'idle';
    let cls = 'off';
    if (!tg.tokenSet) badge = 'no token';
    else if (tg.enabled && tg.running) { badge = 'active'; cls = 'on'; }
    else if (tg.enabled) { badge = 'starting…'; cls = 'on'; }
    else badge = 'paused';
    chanStatusBadge.textContent = badge;
    chanStatusBadge.className = 'auto-badge ' + cls;

    chanToggle.checked = !!tg.enabled;
    chanToggle.disabled = false;
    chanIds.value = (tg.allowedChatIds || []).join(', ');

    const meta = [];
    meta.push(
      `Polling: ${tg.enabled ? 'on' : 'off'} · Bot running: ${tg.running ? 'yes' : 'no'} · Token: ${tg.tokenSet ? 'set (in .env)' : 'not set'}`
    );
    if (tg.activeModel) meta.push(`Active model: ${escapeHtml(tg.activeModel.name)} (${escapeHtml(tg.activeModel.id)})`);
    if (tg.adminChatId && tg.adminChatId.length) meta.push(`Admin chat id${tg.adminChatId.length > 1 ? 's' : ''} (always allowed): ${escapeHtml(tg.adminChatId.join(', '))}`);
    if (tg.lastActivityAt) meta.push(`Last activity: ${fmtWhen(tg.lastActivityAt)} ago`);
    if (tg.lastError) meta.push(`<span class="fs-error">Last error: ${escapeHtml(tg.lastError)}</span>`);
    chanMeta.innerHTML = meta.map((m) => `<div class="chan-meta-line">${m}</div>`).join('');
  }

  async function setChanEnabled(enabled) {
    chanToggle.disabled = true;
    try {
      const res = await fetch('/api/channels/telegram/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not update channel');
      loadChannels();
    } catch (err) {
      chanToggle.checked = !enabled; // revert optimistic toggle
      channelToast(err.message);
    } finally {
      chanToggle.disabled = false;
    }
  }

  async function saveChanIds() {
    const ids = chanIds.value.split(',').map((s) => s.trim()).filter(Boolean);
    const bad = ids.filter((s) => !/^-?\d+$/.test(s));
    try {
      if (bad.length) throw new Error('invalid chat id(s): ' + bad.join(', '));
      const res = await fetch('/api/channels/telegram', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowedChatIds: ids }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not save whitelist');
      channelToast('Whitelist saved.');
      loadChannels();
    } catch (err) {
      channelToast(err.message);
    }
  }

  async function saveChanToken() {
    const token = chanToken.value.trim();
    try {
      const res = await fetch('/api/channels/telegram/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not save token');
      chanToken.value = '';
      channelToast(token ? 'Token saved to .env.' : 'Token cleared from .env.');
      loadChannels();
    } catch (err) {
      channelToast(err.message);
    }
  }

  async function testChan() {
    chanTestResult.textContent = 'Testing…';
    chanTest.disabled = true;
    try {
      const res = await fetch('/api/channels/telegram/test', { method: 'POST' });
      const data = await res.json();
      if (data.ok) {
        chanTestResult.textContent = `✓ Connected as @${data.bot.username || String(data.bot.id || '')} — ${data.bot.first_name || 'Telegram bot'}.`;
      } else {
        chanTestResult.textContent = `✗ ${data.error || 'connection failed'}`;
      }
    } catch (err) {
      chanTestResult.textContent = '✗ ' + err.message;
    } finally {
      chanTest.disabled = false;
    }
  }

  // =====================================================================
  // Browser console (Tools -> Browser)
  // =====================================================================
  const brSetStatus = (html, cls) => {
    browserStatus.innerHTML = html;
    browserStatus.className = 'br-status' + (cls ? ' ' + cls : '');
  };
  const brLog = (html) => {
    const row = document.createElement('div');
    row.className = 'br-log-line';
    row.innerHTML = html;
    browserLog.prepend(row);
    while (browserLog.children.length > 8) browserLog.lastChild.remove();
  };
  const brLoading = (btn, on) => { btn.disabled = on; };

  async function brPost(path, body) {
    const res = await fetch('/api/browser/' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    return res.json();
  }

  async function loadBrowser() {
    try {
      const r = await (await fetch('/api/browser/status')).json();
      if (r.ok && r.up) {
        brSetStatus(`● browser up · ${r.busy}/${r.maxPages} pages busy · ${r.contexts} session context${r.contexts === 1 ? '' : 's'}${r.disconnects ? ' · ⚠ recovered ' + r.disconnects + ' crash(es)' : ''}`, 'br-on');
        return;
      }
      if (r.ok) {
        brSetStatus('○ browser idle — launches on first use', '');
        return;
      }
      brSetStatus('⚠ ' + escapeHtml(r.error || 'failed to read browser status'), 'br-err');
    } catch (e) {
      brSetStatus('⚠ ' + escapeHtml(e.message || String(e)), 'br-err');
    }
  }

  async function brGo() {
    const url = browserUrl.value.trim();
    if (!url) {
      brSetStatus('⚠ enter a URL first', 'br-err');
      return;
    }
    brLoading(browserGo, true);
    brSetStatus('⏳ opening ' + escapeHtml(url) + ' …', '');
    const r = await brPost('goto', { url });
    if (r.ok) {
      brSetStatus(`✔ ${escapeHtml(r.title || r.url)} — HTTP ${r.status == null ? '?' : r.status} · ${r.url} (${r.ms}ms)`, 'br-on');
      brLog(`▶ goto <b>${escapeHtml(url)}</b> → <b>${escapeHtml(r.title || '')}</b> · HTTP ${r.status} · ${r.ms}ms`);
      await brRead(true);
    } else {
      brSetStatus('⚠ ' + escapeHtml(r.error || 'could not open the page'), 'br-err');
      brLog(`✕ goto <b>${escapeHtml(url)}</b> → ${escapeHtml((r.error || '').slice(0, 120))}`);
    }
    brLoading(browserGo, false);
  }

  async function brRead(silent) {
    const r = await brPost('read', {});
    if (r.ok) {
      if (!silent) brSetStatus(`✔ read ${r.chars} chars from ${escapeHtml(r.title || r.url)}${r.truncated ? ' — capped at 4000' : ''}`, 'br-on');
      browserText.textContent = r.content || '(empty page — no visible text)';
      brLog(r.truncated ? `▼ read ${r.chars} chars (truncated to 4000)` : `▼ read ${r.chars} chars`);
    } else {
      brSetStatus('⚠ ' + escapeHtml(r.error || 'read failed'), 'br-err');
    }
  }

  async function brClick() {
    const target = browserClickSel.value.trim();
    if (!target) {
      brSetStatus('⚠ enter a selector or visible text to click', 'br-err');
      return;
    }
    brLoading(browserClickBtn, true);
    const r = await brPost('click', { target });
    if (r.ok) {
      brSetStatus(`✔ clicked <b>${escapeHtml(target)}</b> (${r.via || 'css'}) — now at ${escapeHtml(r.url)}`, 'br-on');
      brLog(`▶ click <b>${escapeHtml(target)}</b> (${r.via || 'css'}) → ${escapeHtml(r.url)}`);
    } else {
      brSetStatus('⚠ ' + escapeHtml(r.error || 'click failed'), 'br-err');
    }
    brLoading(browserClickBtn, false);
  }

  async function brType() {
    const selector = browserTypeSel.value.trim();
    const text = browserTypeText.value;
    if (!selector || !text) {
      brSetStatus('⚠ both a field selector and text are required', 'br-err');
      return;
    }
    const submit = browserTypeSubmit.checked;
    brLoading(browserTypeBtn, true);
    const r = await brPost('type', { selector, text, submit });
    if (r.ok) {
      brSetStatus(`✔ typed ${r.chars} chars into <b>${escapeHtml(selector)}</b>${submit ? ' + Enter' : ''}`, 'br-on');
      brLog(`▶ type <b>${escapeHtml(selector)}</b> "${escapeHtml(text.slice(0, 40))}${text.length > 40 ? '…' : ''}"${submit ? ' + Enter' : ''}`);
    } else {
      brSetStatus('⚠ ' + escapeHtml(r.error || 'type failed'), 'br-err');
    }
    brLoading(browserTypeBtn, false);
  }

  async function brClose() {
    brLoading(browserCloseBtn, true);
    const r = await brPost('close', {});
    if (r.ok) {
      brSetStatus(r.closed ? '✖ session closed — a fresh context starts on next use' : '○ nothing open — session already closed', '');
      browserText.textContent = 'No page loaded yet.';
      brLog('✖ close session');
    } else {
      brSetStatus('⚠ ' + escapeHtml(r.error || 'close failed'), 'br-err');
    }
    brLoading(browserCloseBtn, false);
  }

  function channelToast(msg) {
    let toast = document.getElementById('skillToast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'skillToast';
      toast.className = 'skill-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = '⚠️ ' + msg;
    toast.classList.add('show');
    clearTimeout(channelToast._t);
    channelToast._t = setTimeout(() => toast.classList.remove('show'), 3200);
  }

  // ------------------------------------------------------- webhooks view
  // Inbound endpoints trigger agent runs; outbound webhooks receive event
  // notifications. Both are managed here (create/edit/enable/rotate/test),
  // and the bounded delivery log makes every run inspectable.
  const whSecrets = new Map(); // webhookId -> revealed secret (client-side only)
  const whSameToast = channelToast; // reuse the channels toast helper
  let webhooksData = null;
  let whNameById = new Map(); // webhookId -> name, for delivery-row owner chips
  let whRefreshOnClose = false; // set when a creation keeps the modal open
  let whScriptsDir = ''; // allowed scripts dir, from the list meta

  function whTriggerUrl(slug) {
    return `${location.origin}/api/webhooks/${encodeURIComponent(slug)}`;
  }

  async function loadWebhooks() {
    // Show the loading line only on the very first paint — the three list
    // containers must never be replaced (they are the render targets).
    const fresh =
      !webhooksInboundEl.childElementCount &&
      !webhooksOutboundEl.childElementCount &&
      !webhooksDeliveriesEl.childElementCount;
    if (fresh) webhooksListLoading.classList.remove('hidden');
    try {
      const res = await fetch('/api/webhooks');
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not load webhooks');
      // Populate the delivery filter BEFORE fetching the log so a stale
      // selection (deleted webhook) is reset and the fetch uses the effective id.
      const inbound = Array.isArray(data.inbound) ? data.inbound : [];
      const outbound = Array.isArray(data.outbound) ? data.outbound : [];
      populateWhDeliveriesFilter(inbound, outbound);
      whNameById = new Map();
      for (const w of [...inbound, ...outbound]) whNameById.set(w.id, w.name);
      const whFilter = webhooksDeliveriesFilter.value;
      const resDel = await fetch(`/api/webhooks/deliveries${whFilter ? `?webhookId=${encodeURIComponent(whFilter)}` : ''}`);
      const del = await resDel.json();
      if (!resDel.ok || !del.ok) throw new Error(del.error || 'Could not load deliveries');
      webhooksListLoading.classList.add('hidden');
      webhooksData = {
        inbound,
        outbound,
        deliveries: Array.isArray(del.deliveries) ? del.deliveries : [],
      };
      if (data.meta && data.meta.scriptsDir) {
        whScriptsDir = data.meta.scriptsDir;
        whScriptsDirHint.textContent = whScriptsDir;
      }
      renderWebhooks();
    } catch (err) {
      webhooksListLoading.textContent = `⚠️ ${err.message}`;
      webhooksListLoading.classList.remove('hidden');
      webhooksInboundEl.innerHTML = '';
      webhooksOutboundEl.innerHTML = '';
      webhooksDeliveriesEl.innerHTML = '';
    }
  }

  function renderWebhooks() {
    renderWhInbound(webhooksData.inbound);
    renderWhOutbound(webhooksData.outbound);
    renderWhDeliveries(webhooksData.deliveries);
  }

  function whSecretHtml(id) {
    const secret = whSecrets.get(id);
    if (secret) {
      return `<code class="sc-code wh-secret-code" data-wh-secret="${escapeHtml(id)}">${escapeHtml(secret)}</code>`;
    }
    return `<code class="sc-code wh-secret-code" data-wh-secret="${escapeHtml(id)}">whsec_••••••••••••••••••</code>`;
  }

  function whSecretActions(id) {
    const shown = whSecrets.has(id);
    return `
      <button type="button" class="wh-mini" data-wh-show="${escapeHtml(id)}">${shown ? 'Hide' : 'Show'}</button>
      <button type="button" class="wh-mini" data-wh-copy="${escapeHtml(id)}">Copy</button>
      <button type="button" class="wh-mini" data-wh-rotate="${escapeHtml(id)}">Rotate</button>`;
  }

  function renderWhInbound(list) {
    webhooksInboundEl.innerHTML = '';
    if (!list.length) {
      webhooksInboundEl.innerHTML =
        '<div class="fe-muted">No inbound endpoints yet — create one to let external services trigger the agent.</div>';
      return;
    }
    for (const w of list) {
      const card = document.createElement('div');
      card.className = 'model-card wh-card' + (w.enabled === false ? ' disabled' : '');
      card.setAttribute('data-wh-id', w.id);
      const actionType = w.actionType || 'prompt';
      const isPrompt = actionType === 'prompt';
      const promptCell =
        w.promptTemplate
          ? escapeHtml(w.promptTemplate)
          : 'message / event / context fields (auto)';
      const sessionCell = isPrompt
        ? (w.sessionTemplate ? escapeHtml(w.sessionTemplate) : 'new chat per delivery')
        : '—';
      let actionCell;
      if (actionType === 'skill') actionCell = `skill · ${escapeHtml(w.skill || '—')}`;
      else if (actionType === 'script') {
        actionCell = `${escapeHtml(w.scriptPath || '—')} · ${escapeHtml(w.scriptRunner || 'auto')}${w.scriptTimeoutMs ? ' · ' + w.scriptTimeoutMs + 'ms' : ''}`;
      } else actionCell = promptCell;
      card.innerHTML = `
        <div class="auto-row">
          <span class="auto-ic">🔗</span>
          <div class="model-main">
            <div class="model-name">
              ${escapeHtml(w.name)}
              <span class="auto-badge ${w.enabled === false ? 'off' : 'on'}">${w.enabled === false ? 'paused' : 'active'}</span>
              <span class="auto-badge">inbound${isPrompt ? '' : ' · ' + actionType}</span>
            </div>
            <div class="model-desc">${escapeHtml(w.description || 'Trigger the agent from an external service')}</div>
            <div class="wh-url-row">
              <code class="sc-code">POST ${escapeHtml(whTriggerUrl(w.slug))}</code>
              <button type="button" class="wh-mini" data-wh-copy-url="${escapeHtml(w.id)}" title="Copy the trigger URL">Copy URL</button>
            </div>
            <div class="wh-secret-row">
              ${whSecretHtml(w.id)}${whSecretActions(w.id)}
              <span class="wh-secret-note">${w.hasSecret ? '' : '⚠ no secret — rotate one'}</span>
            </div>
            <div class="model-grid">
              <div class="model-cell"><span class="model-cell-label">${isPrompt ? 'prompt' : 'action'}</span>
                <span class="model-cell-value wh-action-cell" title="${escapeHtml(actionCell)}">${actionCell}</span></div>
              <div class="model-cell"><span class="model-cell-label">session</span>
                <span class="model-cell-value" title="${escapeHtml(sessionCell)}">${sessionCell}</span></div>
              ${isPrompt
                ? `<div class="model-cell"><span class="model-cell-label">max tokens</span>
                <span class="model-cell-value">${w.maxTokens || 2048}</span></div>`
                : `<div class="model-cell"><span class="model-cell-label">runtime</span>
                <span class="model-cell-value">${actionType === 'script' ? (w.scriptTimeoutMs ? w.scriptTimeoutMs + 'ms' : '30s') + ' · sandboxed' : 'skill runner'}</span></div>`}
              <div class="model-cell"><span class="model-cell-label">deliveries</span>
                <span class="model-cell-value">${w.deliveryCount || 0} · last ${fmtWhen(w.lastDeliveryAt)}</span></div>
            </div>
          </div>
          <div class="auto-actions">
            <button type="button" class="auto-run" data-wh-test="${escapeHtml(w.id)}" title="Send a synthetic test delivery">▶ Test</button>
            <button type="button" class="auto-edit" data-wh-edit="${escapeHtml(w.id)}" title="Edit">Edit</button>
            <span class="auto-del-wrap">
              <button type="button" class="auto-del" data-wh-del="${escapeHtml(w.id)}" title="Delete">${TRASH_ICON}</button>
              <span class="auto-confirm hidden" data-wh-confirm>
                <button type="button" class="skill-danger" data-wh-confirm-del="${escapeHtml(w.id)}">Delete</button>
                <button type="button" class="skill-cancel" data-wh-cancel-del>Cancel</button>
              </span>
            </span>
            <label class="switch" title="${w.enabled === false ? 'Enable' : 'Disable'} ${escapeHtml(w.name)}">
              <input type="checkbox" data-wh-toggle="${escapeHtml(w.id)}" ${w.enabled === false ? '' : 'checked'} />
              <span class="slider"></span>
            </label>
          </div>
        </div>`;
      bindWhCard(card, w);
      webhooksInboundEl.appendChild(card);
    }
  }

  function renderWhOutbound(list) {
    webhooksOutboundEl.innerHTML = '';
    if (!list.length) {
      webhooksOutboundEl.innerHTML =
        '<div class="fe-muted">No outbound webhooks yet — get notified when agent tasks complete or fail.</div>';
      return;
    }
    for (const w of list) {
      const card = document.createElement('div');
      card.className = 'model-card wh-card' + (w.enabled === false ? ' disabled' : '');
      card.setAttribute('data-wh-id', w.id);
      const events = (w.events || [])
        .map((e) => `<span class="wh-event-chip">${escapeHtml(e)}</span>`)
        .join(' ');
      card.innerHTML = `
        <div class="auto-row">
          <span class="auto-ic">⬆</span>
          <div class="model-main">
            <div class="model-name">
              ${escapeHtml(w.name)}
              <span class="auto-badge ${w.enabled === false ? 'off' : 'on'}">${w.enabled === false ? 'paused' : 'active'}</span>
              <span class="auto-badge">outbound</span>
            </div>
            <div class="model-desc">${escapeHtml(w.description || 'Event notification')}</div>
            <div class="wh-url-row">
              <code class="sc-code">${escapeHtml(w.url)}</code>
            </div>
            <div class="wh-secret-row">
              ${whSecretHtml(w.id)}${whSecretActions(w.id)}
              <span class="wh-secret-note">${w.hasSecret ? 'payloads signed · X-PAgent-Signature' : 'unsigned — rotate to enable signing'}</span>
            </div>
            <div class="model-grid">
              <div class="model-cell"><span class="model-cell-label">events</span>
                <span class="model-cell-value wh-events">${events || '—'}</span></div>
              <div class="model-cell"><span class="model-cell-label">deliveries</span>
                <span class="model-cell-value">${w.deliveryCount || 0} · last ${fmtWhen(w.lastDeliveryAt)}</span></div>
            </div>
          </div>
          <div class="auto-actions">
            <button type="button" class="auto-run" data-wh-test="${escapeHtml(w.id)}" title="Send a synthetic test.ping">▶ Test</button>
            <button type="button" class="auto-edit" data-wh-edit="${escapeHtml(w.id)}" title="Edit">Edit</button>
            <span class="auto-del-wrap">
              <button type="button" class="auto-del" data-wh-del="${escapeHtml(w.id)}" title="Delete">${TRASH_ICON}</button>
              <span class="auto-confirm hidden" data-wh-confirm>
                <button type="button" class="skill-danger" data-wh-confirm-del="${escapeHtml(w.id)}">Delete</button>
                <button type="button" class="skill-cancel" data-wh-cancel-del>Cancel</button>
              </span>
            </span>
            <label class="switch" title="${w.enabled === false ? 'Enable' : 'Disable'} ${escapeHtml(w.name)}">
              <input type="checkbox" data-wh-toggle="${escapeHtml(w.id)}" ${w.enabled === false ? '' : 'checked'} />
              <span class="slider"></span>
            </label>
          </div>
        </div>`;
      bindWhCard(card, w);
      webhooksOutboundEl.appendChild(card);
    }
  }

  function populateWhDeliveriesFilter(inbound, outbound) {
    const cur = webhooksDeliveriesFilter.value;
    const alive = new Set([...inbound, ...outbound].map((w) => w.id));
    webhooksDeliveriesFilter.innerHTML = '<option value="">All webhooks</option>';
    for (const [label, list] of [['Inbound endpoints', inbound], ['Outbound endpoints', outbound]]) {
      if (!list.length) continue;
      const og = document.createElement('optgroup');
      og.label = label;
      for (const w of list) {
        const op = document.createElement('option');
        op.value = w.id;
        op.textContent = w.name;
        og.appendChild(op);
      }
      webhooksDeliveriesFilter.appendChild(og);
    }
    // A selection pointing at a webhook that no longer exists must not leak
    // into the next fetch — the audit log keeps rows for deleted webhooks.
    webhooksDeliveriesFilter.value = alive.has(cur) ? cur : '';
  }

  function renderWhDeliveries(list) {
    webhooksDeliveriesEl.innerHTML = '';
    const recent = (list || []).slice(0, 30);
    webhooksClearDeliveriesBtn.disabled = !(list || []).length;
    if (!recent.length) {
      webhooksDeliveriesEl.innerHTML =
        '<div class="fe-muted">No deliveries yet. Trigger an inbound webhook (or press Test) and its progress lands here.</div>';
      return;
    }
    webhooksDeliveriesEl.innerHTML = recent
      .map((d) => {
        const dirCls = d.direction === 'out' ? 'wh-del-out' : 'wh-del-in';
        const dirBadge = d.direction === 'out' ? 'OUT' : 'IN';
        const td = d.durationMs != null ? ` · ${d.durationMs}ms` : '';
        const owner = whNameById.get(d.webhookId);
        const ownerChip = owner
          ? `<span class="wh-del-chip" title="${escapeHtml(d.webhookId)}">${escapeHtml(owner)}</span>`
          : '';
        const status =
          d.status === 'success' ? '<span class="auto-status ok">✓</span>' :
          d.status === 'error' ? '<span class="auto-status err">✗</span>' : '<span class="auto-status">···</span>';
        const when = d.at ? fmtWhen(d.at) : '—';
        const exitChip = d.exitCode != null
          ? `<span class="wh-del-http wh-del-exit">exit ${escapeHtml(String(d.exitCode))}${d.timedOut ? ' ⏱' : ''}</span>`
          : '';
        const outBlock = d.detail
          ? `<details class="wh-del-detail"><summary>output</summary><pre>${escapeHtml(d.detail)}</pre></details>`
          : '';
        return `<div class="wh-del-row">
          <span class="wh-del-dir ${dirCls}">${dirBadge}</span>
          ${ownerChip}
          <span class="auto-log-time">${when}</span>
          <span class="wh-del-event">${escapeHtml(d.event || '')}</span>
          ${status}
          ${d.httpStatus ? `<span class="wh-del-http">HTTP ${d.httpStatus}</span>` : ''}
          ${exitChip}
          <span class="auto-log-summary" title="${escapeHtml(d.summary || '')}">${escapeHtml(d.summary || '')}</span>
          <span class="wh-del-meta">${td}${d.runner ? ` · ${escapeHtml(d.runner)}` : ''}${d.sessionId ? ` · ${escapeHtml(d.sessionId)}` : ''}${d.attempts && d.attempts > 1 ? ` · ${d.attempts} tries` : ''}</span>
          ${outBlock}
        </div>`;
      })
      .join('');
  }

  function bindWhCard(card, w) {
    card.querySelector('[data-wh-toggle]').addEventListener('change', (e) =>
      setWhEnabled(w.id, e.target.checked, card));
    card.querySelector('[data-wh-test]').addEventListener('click', () => testWh(w));
    card.querySelector('[data-wh-edit]').addEventListener('click', () => openWhModal(w));
    card.querySelector('[data-wh-copy-url]')?.addEventListener('click', () => {
      copyWhText(whTriggerUrl(w.slug), 'Trigger URL copied');
    });
    card.querySelector('[data-wh-show]').addEventListener('click', () => showWhSecret(w));
    card.querySelector('[data-wh-copy]').addEventListener('click', () => {
      if (!whSecrets.has(w.id)) showWhSecret(w, true).then(() => copyWhText(whSecrets.get(w.id), 'Secret copied'));
      else copyWhText(whSecrets.get(w.id), 'Secret copied');
    });
    card.querySelector('[data-wh-rotate]').addEventListener('click', () => rotateWhSecret(w));
    const delBtn = card.querySelector('[data-wh-del]');
    const confirmEl = card.querySelector('[data-wh-confirm]');
    delBtn.addEventListener('click', () => confirmEl.classList.toggle('hidden'));
    card.querySelector('[data-wh-cancel-del]').addEventListener('click', () => confirmEl.classList.add('hidden'));
    card.querySelector('[data-wh-confirm-del]').addEventListener('click', () => deleteWh(w.id, card));
  }

  function copyWhText(text, label) {
    const done = () => whSameToast(`${label}.`);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else {
      fallbackCopy(text, done);
    }
  }
  function fallbackCopy(text, done) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch { /* clipboard unavailable */ }
    ta.remove();
    done();
  }

  async function setWhEnabled(id, enabled, card) {
    try {
      const res = await fetch(`/api/webhooks/${encodeURIComponent(id)}/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not update webhook');
      loadWebhooks();
    } catch (err) {
      const input = card.querySelector('[data-wh-toggle]');
      if (input) input.checked = !enabled; // revert optimistic toggle
      whSameToast(err.message);
    }
  }

  async function testWh(w) {
    try {
      const res = await fetch(`/api/webhooks/${encodeURIComponent(w.id)}/test`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not start test');
      whSameToast('Test delivery started — watch Recent deliveries.');
      setTimeout(loadWebhooks, 1200);
    } catch (err) {
      whSameToast(err.message);
    }
  }

  async function showWhSecret(w, silent) {
    try {
      const res = await fetch(`/api/webhooks/${encodeURIComponent(w.id)}/reveal`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not reveal secret');
      whSecrets.set(w.id, data.secret);
      const codeEl = document.querySelector(`[data-wh-secret="${CSS.escape(w.id)}"]`);
      const btn = document.querySelector(`[data-wh-show="${CSS.escape(w.id)}"]`);
      if (codeEl) codeEl.textContent = data.secret;
      if (btn) btn.textContent = 'Hide';
    } catch (err) {
      if (!silent) whSameToast(err.message);
      throw err;
    }
  }

  async function rotateWhSecret(w) {
    try {
      const res = await fetch(`/api/webhooks/${encodeURIComponent(w.id)}/rotate`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not rotate secret');
      whSecrets.set(w.id, data.secret);
      const codeEl = document.querySelector(`[data-wh-secret="${CSS.escape(w.id)}"]`);
      const btn = document.querySelector(`[data-wh-show="${CSS.escape(w.id)}"]`);
      if (codeEl) codeEl.textContent = data.secret;
      if (btn) btn.textContent = 'Hide';
      whSameToast('Secret rotated — old signature values are revoked.');
    } catch (err) {
      whSameToast(err.message);
    }
  }

  async function deleteWh(id, card) {
    card.classList.add('deleting');
    try {
      const res = await fetch(`/api/webhooks/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Could not delete webhook');
      whSecrets.delete(id);
      loadWebhooks();
    } catch (err) {
      card.classList.remove('deleting');
      whSameToast(err.message);
    }
  }

  // ------------------------------------------------------- webhook editor modal
  function resetWhForm() {
    webhookForm.reset();
    webhookFormError.classList.add('hidden');
    whSecretCreatedBox.classList.add('hidden');
    whCreatedSecret.textContent = '';
    whMaxTokens.value = '2048';
    whActionType.value = 'prompt';
    whSkill.value = '';
    whScriptPath.value = '';
    whScriptRunner.value = '';
    whScriptTimeoutMs.value = '30000';
    whEvtCompleted.checked = true;
    whEvtError.checked = false;
    whEvtPing.checked = false;
    whKindSelect.disabled = false;
  }

  function syncWhModalFields() {
    const kind = whKindSelect.value;
    const action = whActionType.value;
    document.querySelectorAll('#webhookForm [data-wh]').forEach((el) =>
      el.classList.toggle('hidden', el.dataset.wh !== kind));
    document.querySelectorAll('#webhookForm [data-wh-action]').forEach((el) =>
      el.classList.toggle('hidden', el.dataset.whAction !== action));
  }

  function openWhModal(webhook) {
    resetWhForm();
    if (webhook) {
      const isIn = !!webhook.slug;
      webhookIdInput.value = webhook.id || webhook.slug || '';
      whKindSelect.value = isIn ? 'inbound' : 'outbound';
      whKindSelect.disabled = true; // kind is fixed at creation
      whName.value = webhook.name || '';
      whDesc.value = webhook.description || '';
      if (isIn) {
        whSlug.value = webhook.slug || '';
        whActionType.value = webhook.actionType || 'prompt';
        whSkill.value = webhook.skill || '';
        whScriptPath.value = webhook.scriptPath || '';
        whScriptRunner.value = webhook.scriptRunner || '';
        whScriptTimeoutMs.value = webhook.scriptTimeoutMs || '30000';
        whPromptTemplate.value = webhook.promptTemplate || '';
        whSessionTemplate.value = webhook.sessionTemplate || '';
        whMaxTokens.value = webhook.maxTokens || '2048';
      } else {
        whUrl.value = webhook.url || '';
        whEvtCompleted.checked = (webhook.events || []).includes('task.completed');
        whEvtError.checked = (webhook.events || []).includes('task.error');
        whEvtPing.checked = (webhook.events || []).includes('test.ping');
      }
    } else {
      webhookIdInput.value = '';
      whKindSelect.value = 'inbound';
    }
    syncWhModalFields();
    webhookModal.classList.remove('hidden');
    whName.focus();
  }

  function closeWhModal() {
    webhookModal.classList.add('hidden');
    if (whRefreshOnClose) {
      whRefreshOnClose = false;
      loadWebhooks();
    }
  }

  webhookForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    webhookFormError.classList.add('hidden');
    const id = webhookIdInput.value;
    const kind = whKindSelect.value;
    const body = {
      kind,
      name: whName.value.trim(),
      description: whDesc.value.trim(),
      enabled: true,
    };
    if (kind === 'inbound') {
      body.slug = whSlug.value.trim();
      body.actionType = whActionType.value;
      if (body.actionType === 'skill') {
        body.skill = whSkill.value.trim();
      } else if (body.actionType === 'script') {
        body.scriptPath = whScriptPath.value.trim();
        body.scriptRunner = whScriptRunner.value || '';
        const st = Number(whScriptTimeoutMs.value);
        body.scriptTimeoutMs = Number.isFinite(st) && st >= 100 ? Math.floor(st) : 30000;
      } else {
        body.promptTemplate = whPromptTemplate.value.trim();
        body.sessionTemplate = whSessionTemplate.value.trim();
        const mt = Number(whMaxTokens.value);
        body.maxTokens = Number.isFinite(mt) && mt >= 16 ? Math.min(8192, Math.floor(mt)) : undefined;
      }
    } else {
      body.url = whUrl.value.trim();
      body.events = [
        whEvtCompleted.checked ? 'task.completed' : null,
        whEvtError.checked ? 'task.error' : null,
        whEvtPing.checked ? 'test.ping' : null,
      ].filter(Boolean);
    }
    try {
      const res = await fetch(id ? `/api/webhooks/${encodeURIComponent(id)}` : '/api/webhooks', {
        method: id ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        const msg = (data.errors && data.errors.join(' · ')) || data.error || 'Could not save webhook';
        webhookFormError.textContent = msg;
        webhookFormError.classList.remove('hidden');
        return;
      }
      if (data.secret) {
        // Show the freshly generated secret exactly once, with copy.
        whSecrets.set(data.webhook.id || data.webhook.slug, data.secret);
        whCreatedSecret.textContent = data.secret;
        whSecretCreatedBox.classList.remove('hidden');
        whRefreshOnClose = true; // list refresh happens when the modal closes
        return; // keep the modal open until the user copies/dismisses
      }
      closeWhModal();
      loadWebhooks();
    } catch (err) {
      webhookFormError.textContent = err.message;
      webhookFormError.classList.remove('hidden');
    }
  });

  whCreatedSecretCopy.addEventListener('click', () => copyWhText(whCreatedSecret.textContent, 'Secret copied'));
  webhookModalClose.addEventListener('click', closeWhModal);
  webhookFormCancel.addEventListener('click', closeWhModal);
  whKindSelect.addEventListener('change', syncWhModalFields);
  whActionType.addEventListener('change', syncWhModalFields);
  // Backdrop click closes the modal (same behaviour as the other editors).
  webhookModal.addEventListener('click', (e) => {
    if (e.target === webhookModal) closeWhModal();
  });

  // ==================================================================
  // PLUGINS — Plugin Manager UI + dynamic dashboards + SDK bridge
  // ==================================================================
  state.plugins = []; // current /api/plugins payload
  const pluginFrames = new Map();   // pluginId -> iframe element (dashboard)
  const pluginManifests = {};       // pluginId -> manifest cache
  const toolViewsEl = $('#toolViews');
  let pluginToastTimer = null;

  // Boot-time collapse state for the nested Plugins sub-nav (own key, same
  // contract as pagent.toolsCollapsed; '0'/'1' win, garbage falls back).
  state.pluginNavCollapsed = (() => {
    try { return localStorage.getItem('pagent.pluginNavCollapsed') === '1'; } catch { return false; }
  })();

  function pluginToast(message, kind) {
    let el = document.getElementById('pluginToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'pluginToast';
      el.className = 'plugin-toast';
      document.body.appendChild(el);
    }
    el.textContent = message;
    el.className = 'plugin-toast show' + (kind === 'error' ? ' err' : '');
    clearTimeout(pluginToastTimer);
    pluginToastTimer = setTimeout(() => el.classList.remove('show'), 4200);
  }

  async function loadPlugins() {
    const r = await fetch('/api/plugins').then((x) => x.json());
    if (!r || !r.ok || !Array.isArray(r.plugins)) throw new Error('bad /api/plugins response');
    state.plugins = r.plugins;
    for (const p of r.plugins) pluginManifests[p.id] = p.manifest;
    renderPluginNav();
    renderPluginCards();
  }

  // ------------------------------------------------------------------
  // Sidebar: Tools -> Plugins (collapsible parent + dynamic sub-items)
  // ------------------------------------------------------------------
  function renderPluginNav() {
    pluginNavItemsEl.innerHTML = '';
    const dashboards = (state.plugins || []).filter(
      (p) => p.status !== 'error' && p.enabled && p.manifest && p.manifest.ui
    );
    pluginNavBadgeEl.textContent = String(dashboards.length);
    pluginNavBadgeEl.classList.toggle('hidden', dashboards.length === 0);
    const header = document.querySelector('[data-section="plugin-nav"]');
    const body = header && header.nextElementSibling;
    if (header && body) {
      const open = !state.pluginNavCollapsed;
      header.classList.toggle('open', open);
      body.classList.toggle('open', open);
    }
    for (const p of dashboards) {
      const m = p.manifest;
      const label = (m.ui && m.ui.navLabel) || m.name;
      const btn = document.createElement('button');
      btn.className = 'sidebar-tool-item plugin-dash-btn';
      btn.dataset.pluginView = 'plugin:' + p.id;
      btn.title = 'Open the ' + label + ' dashboard';
      const icon = document.createElement('span');
      icon.className = 'plugin-nav-icon';
      if (typeof m.icon === 'string' && /^(https?:|\/)/.test(m.icon)) {
        const img = document.createElement('img');
        img.src = m.icon;
        img.alt = '';
        icon.appendChild(img);
      } else {
        icon.textContent = (typeof m.icon === 'string' && m.icon) || '🧩';
      }
      const name = document.createElement('span');
      name.className = 'truncate';
      name.textContent = label;
      btn.appendChild(icon);
      btn.appendChild(name);
      btn.addEventListener('click', () => {
        ensurePluginView(p.id, m);
        showView('plugin:' + p.id);
        closeSidebar();
      });
      pluginNavItemsEl.appendChild(btn);
      // Pre-register the panel + iframe (src stays unset — the dashboard
      // only loads when actually opened), so showView / a persisted split
      // pane can resolve this view at any time. Runs AFTER the button is in
      // the DOM so NAV_BTNS picks up the highlight target.
      ensurePluginView(p.id);
    }
    buildSplitSwitcherOptions();
  }

  // The split-pane quick switcher lists every tool view; plugin dashboards
  // join it so the pane can switch to a plugin without touching the chat.
  function buildSplitSwitcherOptions() {
    const sel = document.getElementById('splitToolSwitcher');
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = '';
    for (const t of SPLIT_TOOLS) {
      if (t.startsWith('plugin:')) continue; // plugin entries added below
      const o = document.createElement('option');
      o.value = t;
      o.textContent = SUBTITLES[t] || t;
      sel.appendChild(o);
    }
    for (const p of state.plugins || []) {
      if (p.status === 'error' || !p.enabled || !p.manifest || !p.manifest.ui) continue;
      const o = document.createElement('option');
      o.value = 'plugin:' + p.id;
      o.textContent = '🧩 ' + ((p.manifest.ui && p.manifest.ui.navLabel) || p.manifest.name);
      sel.appendChild(o);
    }
    if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
  }

  // ------------------------------------------------------------------
  // Dynamic dashboard views (registered into PANELS/SUBTITLES/NAV_BTNS/
  // SPLIT_TOOLS so single-pane AND split-pane routing work unchanged)
  // ------------------------------------------------------------------
  function repr(s) { return String(s == null ? '' : s); }

  function ensurePluginView(id) {
    const name = 'plugin:' + id;
    if (PANELS[name]) {
      // Panel already registered — still refresh the nav-button mapping:
      // renderPluginNav() rebuilds buttons on every load, so a stale
      // reference would point at a detached node.
      NAV_BTNS[name] = document.querySelector('[data-plugin-view="' + name + '"]') || NAV_BTNS[name];
      return name;
    }
    const m = pluginManifests[id] || {};
    const label = (m.ui && m.ui.navLabel) || m.name || id;
    const el = document.createElement('main');
    el.id = 'pluginView-' + id;
    el.className = 'view-panel hidden flex-1 flex flex-col min-h-0 overflow-hidden';
    el.innerHTML =
      '<div class="fe-topbar shrink-0">' +
      '<button class="fe-btn-back plugin-dash-back" title="Back to chat">' +
      '<svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">' +
      '<path stroke-linecap="round" stroke-linejoin="round" d="M15 19l-7-7 7-7" /></svg><span>Chat</span></button>' +
      '<div class="fe-view-title"></div>' +
      '<button class="fe-btn-back plugin-dash-refresh" title="Reload this dashboard">' +
      '<svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">' +
      '<path stroke-linecap="round" stroke-linejoin="round" d="M4 4v6h6M20 20v-6h-6M20 9a8 8 0 0 0-14.5-3M4 15a8 8 0 0 0 14.5 3" />' +
      '</svg><span>Reload</span></button></div>' +
      '<div class="plugin-dash-wrap flex-1 min-h-0 overflow-hidden">' +
      '<iframe class="plugin-frame" title="' + repr(label) + ' dashboard" ' +
      'allow="clipboard-write; clipboard-read"></iframe></div>';
    toolViewsEl.appendChild(el);
    el.querySelector('.fe-view-title').textContent = label;
    PANELS[name] = el;
    SUBTITLES[name] = label;
    NAV_BTNS[name] = document.querySelector('[data-plugin-view="' + name + '"]');
    if (!SPLIT_TOOLS.includes(name)) SPLIT_TOOLS.push(name);
    el.querySelector('.plugin-dash-back').addEventListener('click', () => showView('chat'));
    el.querySelector('.plugin-dash-refresh').addEventListener('click', () => {
      const frame = pluginFrames.get(id);
      if (frame && frame.src) frame.src = frame.src; // same-src assignment reloads
    });
    const frame = el.querySelector('iframe.plugin-frame');
    pluginFrames.set(id, frame);
    // Safety net: plugins whose page forgot <script src="/js/plugin-sdk.js">
    // still get the SDK (best-effort; the demo plugin references it itself).
    frame.addEventListener('load', () => {
      try {
        const w = frame.contentWindow;
        if (!w || w.PAgentPluginSDK) return;
        const s = w.document.createElement('script');
        s.src = '/js/plugin-sdk.js';
        w.document.head.appendChild(s);
      } catch { /* not injectable (cross-origin/not ready) — plugin must self-reference */ }
    });
    return name;
  }

  function loadPluginDashboard(id) {
    const p = (state.plugins || []).find((x) => x.id === id);
    const m = (p && p.manifest) || pluginManifests[id];
    if (!m || !m.ui) return; // no dashboard — manager view explains why
    ensurePluginView(id);
    const frame = pluginFrames.get(id);
    if (frame && !frame.getAttribute('src')) {
      const entry = m.ui.entry || 'index.html';
      let src = '/plugin-assets/' + encodeURIComponent(id) + '/' + entry;
      if (m.ui.defaultRoute && m.ui.defaultRoute !== '/') {
        src += '#' + repr(m.ui.defaultRoute).replace(/^#/, '');
      }
      frame.setAttribute('src', src);
    } else if (frame && frame.getAttribute('src')) {
      // Already open — reload the dashboard so fresh content (e.g. updated
      // plugin assets or settings) is picked up; re-assigning the same src
      // would be a no-op in the browser.
      try { frame.contentWindow.location.reload(); } catch { /* not ready */ }
    }
  }

  // ------------------------------------------------------------------
  // SDK bridge: window.PAgentPluginSDK requests in plugin iframes are
  // answered here. The SDK always stamps its pluginId; the host replies to
  // the known iframe window (works in browsers AND jsdom harnesses).
  // ------------------------------------------------------------------
  window.addEventListener('message', async (ev) => {
    const d = ev && ev.data;
    if (!d || !d.__pagent || !d.type || !d.pluginId) return;
    const frame = pluginFrames.get(d.pluginId);
    if (!frame) return;
    // Sender check: ignore spoofed messages from other windows (jsdom
    // leaves ev.source null, so a null source is tolerated).
    if (ev.source && ev.source !== frame.contentWindow) return;
    if (ev.origin && window.location.origin && ev.origin !== window.location.origin) return;
    const reply = (result, error) => {
      try {
        frame.contentWindow.postMessage({ __pagent: true, id: d.id, result: result || null, error: error || null }, '*');
      } catch { /* frame gone */ }
    };
    try {
      const payload = d.payload || {};
      switch (d.type) {
        case 'getManifest': {
          const m = pluginManifests[d.pluginId] || null;
          if (!m) return reply(null, 'plugin manifest not found');
          return reply(m);
        }
        case 'getSettings': {
          const r = await fetch('/api/plugins/' + encodeURIComponent(d.pluginId) + '/settings').then((x) => x.json());
          if (!r || !r.ok) return reply(null, (r && r.error) || 'settings request failed');
          return reply(r.settings || {});
        }
        case 'saveSettings': {
          const r = await fetch('/api/plugins/' + encodeURIComponent(d.pluginId) + '/settings', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload || {}),
          }).then((x) => x.json());
          if (!r || !r.ok) return reply(null, (r && r.error) || 'save failed');
          return reply(r.settings || {});
        }
        case 'api': {
          const reqPath = repr(payload.path || '');
          const opts = payload.opts || {};
          const headers = Object.assign({}, opts.headers || {});
          if (opts.body && typeof opts.body === 'object' && !(opts.body instanceof FormData) && !headers['Content-Type']) {
            headers['Content-Type'] = 'application/json';
          }
          const res = await fetch(reqPath, Object.assign({}, opts, { headers }));
          const text = await res.text();
          let data = text;
          try { data = JSON.parse(text); } catch { /* plain text */ }
          return reply({ status: res.status, ok: res.ok, data });
        }
        case 'triggerAgent': {
          const text = repr(payload.text).trim();
          if (!text) return reply(null, 'prompt text is required');
          if (state.streaming) return reply(null, 'agent is busy — the current turn must finish first');
          promptInput.value = text;
          sendMessage();
          return reply({ ok: true, sessionId: state.currentId });
        }
        case 'notify': {
          pluginToast(repr(payload.message), payload.kind === 'error' ? 'error' : 'ok');
          return reply({ ok: true });
        }
        case 'openView': {
          const name = repr(payload.name);
          if (!PANELS[name]) return reply(null, 'unknown view: ' + name);
          showView(name);
          return reply({ ok: true });
        }
        default:
          return reply(null, 'unknown SDK call: ' + d.type);
      }
    } catch (e) {
      reply(null, String((e && e.message) || e));
    }
  });

  // ------------------------------------------------------------------
  // Plugin Manager view
  // ------------------------------------------------------------------
  const STATUS_BADGE = {
    enabled: ['ok', '● enabled'],
    disabled: ['off', '○ disabled'],
    error: ['err', '✕ error'],
  };

  function pluginCard(p) {
    const m = p.manifest || {};
    const card = document.createElement('div');
    card.className = 'plugin-card' + (p.status === 'error' ? ' is-error' : '');
    const head = document.createElement('div');
    head.className = 'plugin-card-head';
    const icon = document.createElement('span');
    icon.className = 'plugin-card-icon';
    if (typeof m.icon === 'string' && /^(https?:|\/)/.test(m.icon)) {
      const img = document.createElement('img');
      img.src = m.icon;
      img.alt = '';
      icon.appendChild(img);
    } else {
      icon.textContent = (typeof m.icon === 'string' && m.icon) || '🧩';
    }
    const title = document.createElement('div');
    title.className = 'plugin-card-title-row';
    const nameEl = document.createElement('span');
    nameEl.className = 'plugin-card-name';
    nameEl.textContent = m.name || p.id;
    const ver = document.createElement('span');
    ver.className = 'plugin-card-ver';
    ver.textContent = m.version ? 'v' + m.version : '';
    if (m.builtin) {
      const builtin = document.createElement('span');
      builtin.className = 'plugin-card-builtin';
      builtin.textContent = 'built-in';
      title.appendChild(builtin);
    }
    title.appendChild(nameEl);
    title.appendChild(ver);
    const badge = document.createElement('span');
    const b = STATUS_BADGE[p.status] || STATUS_BADGE.error;
    badge.className = 'plugin-status ' + b[0];
    badge.textContent = b[1];
    head.appendChild(icon);
    head.appendChild(title);
    head.appendChild(badge);
    card.appendChild(head);

    if (m.description) {
      const desc = document.createElement('p');
      desc.className = 'plugin-card-desc';
      desc.textContent = m.description;
      card.appendChild(desc);
    }
    if (m.author) {
      const auth = document.createElement('p');
      auth.className = 'plugin-card-author';
      auth.textContent = 'by ' + m.author + ' · ' + p.id;
      card.appendChild(auth);
    }
    if (p.error) {
      const err = document.createElement('p');
      err.className = 'plugin-card-error';
      err.textContent = '⚠ ' + p.error;
      card.appendChild(err);
    }
    if (Array.isArray(m.permissions) && m.permissions.length) {
      const chips = document.createElement('div');
      chips.className = 'plugin-chips';
      for (const perm of m.permissions) {
        const chip = document.createElement('span');
        chip.className = 'plugin-chip';
        chip.textContent = perm;
        chips.appendChild(chip);
      }
      card.appendChild(chips);
    }

    const actions = document.createElement('div');
    actions.className = 'plugin-actions';
    const mk = (label, action, extra) => {
      const b = document.createElement('button');
      b.className = 'fe-action-btn' + (extra || '');
      b.textContent = label;
      b.dataset.pluginId = p.id;
      b.dataset.pluginAction = action;
      actions.appendChild(b);
      return b;
    };
    if (p.status === 'error') {
      mk('Enable', 'enable');
    } else {
      mk(p.enabled ? 'Disable' : 'Enable', 'toggle', p.enabled ? ' destructive' : '');
    }
    if (p.manifest && (p.enabled || p.status === 'error')) mk('Reload', 'reload');
    if (Array.isArray(m.settingsSchema) && m.settingsSchema.length) mk('Settings', 'settings');
    if (m.ui && p.status !== 'error') {
      const open = mk('Open dashboard', 'open');
      if (!p.enabled) open.disabled = true;
    }
    if (!m.builtin) mk('Uninstall', 'uninstall', ' destructive');
    card.appendChild(actions);
    return card;
  }

  async function renderPluginCards() {
    const list = state.plugins || [];
    pluginsListEl.innerHTML = '';
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'fe-muted';
      empty.textContent = 'No plugins installed yet — scaffold one with “New” above, or install a plugin directory/archive.';
      pluginsListEl.appendChild(empty);
      return;
    }
    for (const p of list) pluginsListEl.appendChild(pluginCard(p));
  }

  // Card actions (delegated — the list re-renders wholesale on every load).
  pluginsListEl.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-plugin-action]');
    if (!btn || btn.disabled) return;
    const id = btn.dataset.pluginId;
    const action = btn.dataset.pluginAction;
    btn.disabled = true;
    try {
      if (action === 'toggle') {
        const p = (state.plugins || []).find((x) => x.id === id);
        const target = p && p.enabled ? 'disable' : 'enable';
        await fetch('/api/plugins/' + encodeURIComponent(id) + '/' + target, { method: 'POST' });
        await loadPlugins();
      } else if (action === 'enable' || action === 'disable') {
        await fetch('/api/plugins/' + encodeURIComponent(id) + '/' + action, { method: 'POST' });
        await loadPlugins();
      } else if (action === 'reload') {
        await fetch('/api/plugins/' + encodeURIComponent(id) + '/reload', { method: 'POST' });
        await loadPlugins();
      } else if (action === 'open') {
        const p = (state.plugins || []).find((x) => x.id === id);
        if (p) pluginManifests[id] = p.manifest;
        ensurePluginView(id);
        showView('plugin:' + id);
      } else if (action === 'settings') {
        await openPluginSettings(id);
      } else if (action === 'uninstall') {
        if (!window.confirm('Uninstall plugin “' + id + '” and delete its directory?')) return;
        const r = await fetch('/api/plugins/' + encodeURIComponent(id), { method: 'DELETE' }).then((x) => x.json());
        if (r && !r.ok) { pluginToast((r && r.error) || 'uninstall failed', 'error'); return; }
        // Drop the dashboard view so a disabled/uninstalled plugin leaves
        // nothing behind in PANELS/SPLIT_TOOLS.
        const name = 'plugin:' + id;
        if (PANELS[name]) {
          const el = PANELS[name];
          if (el && el.parentNode) el.parentNode.removeChild(el);
          delete PANELS[name];
          delete SUBTITLES[name];
          delete NAV_BTNS[name];
          const i = SPLIT_TOOLS.indexOf(name);
          if (i >= 0) SPLIT_TOOLS.splice(i, 1);
          pluginFrames.delete(id);
          if (state.split && state.splitTool === name) state.splitTool = 'files';
        }
        await loadPlugins();
      }
    } catch (err) {
      pluginToast(String((err && err.message) || err), 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // ------------------------------------------------------------------
  // Plugin settings modal
  // ------------------------------------------------------------------
  function settingsControl(schema, value) {
    const wrap = document.createElement('div');
    wrap.className = 'modal-field plugin-settings-field';
    const label = document.createElement('label');
    label.textContent = schema.label || schema.key;
    wrap.appendChild(label);
    const key = schema.key;
    if (schema.type === 'boolean') {
      const lb = document.createElement('label');
      lb.className = 'wh-check';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = !!value;
      input.dataset.sk = key;
      const span = document.createElement('span');
      span.textContent = schema.hint || 'enabled';
      lb.appendChild(input);
      lb.appendChild(span);
      wrap.appendChild(lb);
    } else if (schema.type === 'select') {
      const sel = document.createElement('select');
      sel.className = 'modal-select';
      sel.dataset.sk = key;
      for (const opt of schema.options || []) {
        const o = document.createElement('option');
        o.value = String(opt.value);
        o.textContent = opt.label || String(opt.value);
        if (String(opt.value) === String(value)) o.selected = true;
        sel.appendChild(o);
      }
      wrap.appendChild(sel);
    } else {
      const input = document.createElement('input');
      input.dataset.sk = key;
      input.placeholder = schema.placeholder || '';
      if (schema.type === 'number') input.type = 'number';
      input.value = value === undefined || value === null ? '' : String(value);
      wrap.appendChild(input);
    }
    if (schema.hint && schema.type !== 'boolean') {
      const hint = document.createElement('p');
      hint.className = 'auto-hint';
      hint.textContent = schema.hint;
      wrap.appendChild(hint);
    }
    return wrap;
  }

  async function openPluginSettings(id) {
    const p = (state.plugins || []).find((x) => x.id === id);
    if (!p || !p.manifest) return;
    pluginSettingsTitleEl.textContent = (p.manifest.name || id) + ' — settings';
    pluginSettingsDescEl.textContent = p.manifest.description || '';
    pluginSettingsIdEl.value = id;
    pluginSettingsErrorEl.classList.add('hidden');
    const r = await fetch('/api/plugins/' + encodeURIComponent(id) + '/settings').then((x) => x.json());
    const values = (r && r.settings) || {};
    pluginSettingsFieldsEl.innerHTML = '';
    for (const s of p.manifest.settingsSchema || []) {
      const v = values[s.key] !== undefined ? values[s.key] : s.default;
      pluginSettingsFieldsEl.appendChild(settingsControl(s, v));
    }
    pluginSettingsModalEl.classList.remove('hidden');
  }

  function closePluginSettings() {
    pluginSettingsModalEl.classList.add('hidden');
  }

  pluginSettingsFormEl.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = pluginSettingsIdEl.value;
    const patch = {};
    for (const field of pluginSettingsFieldsEl.querySelectorAll('[data-sk]')) {
      const key = field.dataset.sk;
      if (field.type === 'checkbox') patch[key] = field.checked;
      else if (field.type === 'number') patch[key] = field.value === '' ? null : Number(field.value);
      else patch[key] = field.value;
    }
    pluginSettingsErrorEl.classList.add('hidden');
    const r = await fetch('/api/plugins/' + encodeURIComponent(id) + '/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }).then((x) => x.json());
    if (!r || !r.ok) {
      pluginSettingsErrorEl.textContent = (r && r.error) || 'save failed';
      pluginSettingsErrorEl.classList.remove('hidden');
      return;
    }
    closePluginSettings();
    pluginToast('Settings saved for ' + id + ' ✓');
    await loadPlugins();
  });
  document.getElementById('pluginSettingsClose').addEventListener('click', closePluginSettings);
  document.getElementById('pluginSettingsCancel').addEventListener('click', closePluginSettings);
  pluginSettingsModalEl.addEventListener('click', (e) => {
    if (e.target === pluginSettingsModalEl) closePluginSettings();
  });

  // ------------------------------------------------------------------
  // Install / scaffold forms
  // ------------------------------------------------------------------
  function togglePluginForm(showInstall) {
    pluginsFormArea.classList.remove('hidden');
    pluginsInstallForm.classList.toggle('hidden', !showInstall);
    pluginsScaffoldForm.classList.toggle('hidden', showInstall);
    if (showInstall) pluginsInstallSource.focus();
    else pluginsScaffoldId.focus();
  }
  pluginsInstallBtn.addEventListener('click', () => togglePluginForm(true));
  pluginsScaffoldBtn.addEventListener('click', () => togglePluginForm(false));

  pluginsInstallGo.addEventListener('click', async () => {
    const source = pluginsInstallSource.value.trim();
    if (!source) { pluginsInstallMsg.textContent = 'Enter a directory or archive path.'; pluginsInstallMsg.className = 'plugin-form-msg err'; return; }
    pluginsInstallGo.disabled = true;
    try {
      const r = await fetch('/api/plugins/install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source }),
      }).then((x) => x.json());
      if (r && r.ok) {
        pluginsInstallSource.value = '';
        pluginsInstallMsg.textContent = 'Installed ' + r.id + ' (enabled).';
        pluginsInstallMsg.className = 'plugin-form-msg ok';
        await loadPlugins();
      } else {
        pluginsInstallMsg.textContent = (r && r.error) || 'install failed';
        pluginsInstallMsg.className = 'plugin-form-msg err';
      }
    } catch (err) {
      pluginsInstallMsg.textContent = String((err && err.message) || err);
      pluginsInstallMsg.className = 'plugin-form-msg err';
    } finally {
      pluginsInstallGo.disabled = false;
    }
  });
  pluginsInstallSource.addEventListener('keydown', (e) => { if (e.key === 'Enter') pluginsInstallGo.click(); });

  pluginsScaffoldGo.addEventListener('click', async () => {
    const id = pluginsScaffoldId.value.trim();
    if (!id) { pluginsScaffoldMsg.textContent = 'Enter a plugin id (lowercase letters, digits, dashes).'; pluginsScaffoldMsg.className = 'plugin-form-msg err'; return; }
    pluginsScaffoldGo.disabled = true;
    try {
      const r = await fetch('/api/plugins/scaffold', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, name: pluginsScaffoldName.value.trim(), withUi: pluginsScaffoldUi.checked }),
      }).then((x) => x.json());
      if (r && r.ok) {
        pluginsScaffoldId.value = '';
        pluginsScaffoldName.value = '';
        pluginsScaffoldMsg.textContent = 'Created plugins/' + r.id + '/ — now enabled.';
        pluginsScaffoldMsg.className = 'plugin-form-msg ok';
        await loadPlugins();
      } else {
        pluginsScaffoldMsg.textContent = (r && r.error) || 'scaffold failed';
        pluginsScaffoldMsg.className = 'plugin-form-msg err';
      }
    } catch (err) {
      pluginsScaffoldMsg.textContent = String((err && err.message) || err);
      pluginsScaffoldMsg.className = 'plugin-form-msg err';
    } finally {
      pluginsScaffoldGo.disabled = false;
    }
  });
  pluginsScaffoldId.addEventListener('keydown', (e) => { if (e.key === 'Enter') pluginsScaffoldGo.click(); });

  pluginsBtn.addEventListener('click', () => { showView('plugins'); closeSidebar(); });
  pluginsBackChat.addEventListener('click', () => showView('chat'));
  pluginsRefresh.addEventListener('click', () => loadPlugins().catch((err) => pluginToast(String(err && err.message || err), 'error')));

  webhooksBtn.addEventListener('click', () => { showView('webhooks'); closeSidebar(); });
  browserBtn.addEventListener('click', () => { showView('browser'); closeSidebar(); });
  webhooksBackChat.addEventListener('click', () => showView('chat'));
  browserBackChat.addEventListener('click', () => showView('chat'));
  browserRefresh.addEventListener('click', loadBrowser);
  browserGo.addEventListener('click', brGo);
  browserUrl.addEventListener('keydown', (e) => { if (e.key === 'Enter') brGo(); });
  browserReadBtn.addEventListener('click', () => brRead(false));
  browserClickBtn.addEventListener('click', brClick);
  browserTypeBtn.addEventListener('click', brType);
  browserCloseBtn.addEventListener('click', brClose);
  async function clearWhDeliveries() {
    const n = webhooksData.deliveries.length;
    if (!n) return;
    const filter = webhooksDeliveriesFilter.value;
    const scopeNote = filter ? ' in the selected filter' : '';
    if (!window.confirm(`Clear ${n} recorded delivery log entr${n === 1 ? 'y' : 'ies'}${scopeNote}? Configured webhooks and their secrets stay untouched.`)) {
      return;
    }
    webhooksClearDeliveriesBtn.disabled = true;
    try {
      const res = await fetch(`/api/webhooks/deliveries${filter ? `?webhookId=${encodeURIComponent(filter)}` : ''}`, { method: 'DELETE' });
      const r = await res.json();
      if (!res.ok || !r.ok) throw new Error(r.error || 'clear failed');
      webhooksData.deliveries = [];
      renderWhDeliveries([]); // empty the list immediately
      await loadWebhooks().catch(() => {}); // cards' delivery counters + last-delivery refresh
      whSameToast(`Cleared ${r.cleared} delivery log entr${r.cleared === 1 ? 'y' : 'ies'}.`);
    } catch (err) {
      webhooksClearDeliveriesBtn.disabled = false;
      whSameToast(`⚠️ ${err.message}`);
    }
  }

  webhooksRefresh.addEventListener('click', () => loadWebhooks());
  webhooksAddBtn.addEventListener('click', () => openWhModal(null));
  webhooksClearDeliveriesBtn.addEventListener('click', clearWhDeliveries);
  webhooksDeliveriesFilter.addEventListener('change', () => loadWebhooks());

  channelsBtn.addEventListener('click', () => { showView('channels'); closeSidebar(); });
  channelsBackChat.addEventListener('click', () => showView('chat'));
  channelsRefresh.addEventListener('click', () => loadChannels());
  chanToggle.addEventListener('change', () => setChanEnabled(chanToggle.checked));
  chanIdsSave.addEventListener('click', saveChanIds);
  chanTokenSave.addEventListener('click', saveChanToken);
  chanTest.addEventListener('click', testChan);

  // ------------------------------------------------------------- init
  $('#newChatBtn').addEventListener('click', newChat);

  (async function init() {
    // Plugins boot: fetch /api/plugins, render the Tools -> Plugins sub-nav
    // and pre-register dashboard views BEFORE workspace-state replay so a
    // persisted split pane pointing at a plugin view resolves cleanly.
    try { await loadPlugins(); } catch (e) { console.log('plugins init failed:', e); }
    restoreWorkspaceState(); // replay persisted split + Tools-collapse state
    await loadSessions();
    if (state.sessions.length) switchSession(state.sessions[0].id);
    else renderMessages();
    checkHealth();
    refreshModelStatus();
    refreshSysMetrics();
    setInterval(checkHealth, 15000);
    setInterval(refreshSysMetrics, 5000);
    // Keep the model lifecycle badge + the automations/channels/webhooks lists fresh.
    setInterval(() => {
      refreshModelStatus();
      if (state.view === 'automations') loadAutomations();
      if (state.view === 'channels') loadChannels();
      if (state.view === 'webhooks') loadWebhooks();
    }, 15000);
  })();
})();