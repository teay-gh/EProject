'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');
const shortcuts = require('./lib/shortcuts');

function on(channel, handler) {
  const listener = (_event, payload) => handler(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('eproject', {
  store: {
    getAll: () => ipcRenderer.invoke('store:getAll'),
    getProject: (id) => ipcRenderer.invoke('store:getProject', id),
    createProject: (data) => ipcRenderer.invoke('store:createProject', data),
    updateProject: (id, data) => ipcRenderer.invoke('store:updateProject', id, data),
    setOrder: (ids) => ipcRenderer.invoke('store:setOrder', ids),
    deleteProject: (id) => ipcRenderer.invoke('store:deleteProject', id),
    getSettings: () => ipcRenderer.invoke('store:getSettings'),
    setSettings: (patch) => ipcRenderer.invoke('store:setSettings', patch),
    exportAll: () => ipcRenderer.invoke('store:exportAll'),
    importAll: () => ipcRenderer.invoke('store:importAll'),
  },
  /* 同一项目只能在一个 EProject 窗口打开；锁在 userData/project-locks/。 */
  projectLocks: {
    list: () => ipcRenderer.invoke('projectLocks:list'),
    acquire: (id) => ipcRenderer.invoke('projectLocks:acquire', id),
    release: (id) => ipcRenderer.invoke('projectLocks:release', id),
  },
  workspace: {
    createSoftwareDir: (payload) => ipcRenderer.invoke('workspace:createSoftwareDir', payload || {}),
  },
  dialog: {
    pickFile: (opts) => ipcRenderer.invoke('dialog:pickFile', opts),
    pickFiles: (opts) => ipcRenderer.invoke('dialog:pickFiles', opts),
    pickDir: (opts) => ipcRenderer.invoke('dialog:pickDir', opts),
    saveFile: (opts) => ipcRenderer.invoke('dialog:saveFile', opts),
  },
  /* 技术手册（2026-12-12）：<硬件工程>/EProject数据/技术手册/ 的扫描、导入外部 PDF、打开文件夹。 */
  datasheet: {
    scan: (hwRoot) => ipcRenderer.invoke('datasheet:scan', hwRoot),
    import: (hwRoot, paths) => ipcRenderer.invoke('datasheet:import', hwRoot, paths),
    reveal: (hwRoot) => ipcRenderer.invoke('datasheet:reveal', hwRoot),
  },
  /* AI 附件：图片 / 其他文件（2026-12-13）：导入选中文件 → 拷贝到指定目录；打开文件夹。 */
  attach: {
    import: (opts) => ipcRenderer.invoke('attach:import', opts || {}),
    stage: (opts) => ipcRenderer.invoke('attach:stage', opts || {}),
    reveal: (dir) => ipcRenderer.invoke('attach:reveal', dir),
  },
  /* Electron 33 起 File.path 不再可靠：拖入/粘贴的文件用 webUtils 取真实路径 */
  webUtils: {
    pathForFile: (file) => {
      try { return webUtils.getPathForFile(file) || ''; } catch { return ''; }
    },
  },
  /* 区域独立窗口（用户 2026-09-29）：把一个区域整体搬到独立窗口 / 全屏 / 发送到第二屏幕。
     detached.html 用的是同一个 preload，所以两边都是这一套 API。 */
  pane: {
    open: (kind, payload) => ipcRenderer.invoke('pane:open', kind, payload),
    state: () => ipcRenderer.invoke('pane:paneState'),
    close: (kind) => ipcRenderer.invoke('pane:close', kind),
    context: (kind) => ipcRenderer.invoke('pane:context', kind),
    push: (kind, payload) => ipcRenderer.send('pane:push', kind, payload),
    setFullscreen: (kind, on) => ipcRenderer.invoke('pane:fullscreen', kind, on),
    onClosed: (cb) => ipcRenderer.on('pane:closed', (_e, kind) => cb(kind)),
    onContent: (cb) => ipcRenderer.on('pane:content', (_e, payload) => cb(payload)),
    /* 独立窗口里的操作回主窗口执行（用户 2026-09-29：发送到第二屏幕后功能不能缩水） */
    action: (payload) => ipcRenderer.send('pane:action', payload),
    onAction: (cb) => ipcRenderer.on('pane:action', (_e, payload) => cb(payload)),
  },
  kicad: {
    scanDir: (dir) => ipcRenderer.invoke('kicad:scanDir', dir),
    inspectProject: (projectFile) => ipcRenderer.invoke('kicad:inspectProject', projectFile),
    peekSch: (schPath) => ipcRenderer.invoke('kicad:peekSch', schPath),
    connectedRefs: (pcbFile, ref) => ipcRenderer.invoke('kicad:connectedRefs', pcbFile, ref),
    exportSvg: (filePath, kind) => ipcRenderer.invoke('kicad:exportSvg', filePath, kind),
    pcbLayers: (filePath) => ipcRenderer.invoke('kicad:pcbLayers', filePath),
    ibomEnsure: (pcbFile, opts) => ipcRenderer.invoke('kicad:ibomEnsure', pcbFile, opts || {}),
    geometry: (payload) => ipcRenderer.invoke('kicad:geometry', payload || {}),
    listThemes: () => ipcRenderer.invoke('kicad:themes'),
    // 设置 → 内置工具：选本机 KiCad 安装目录（'' = 清空，已无内置兜底）
    setRoot: (dir) => ipcRenderer.invoke('kicad:setRoot', dir),
    // 设置 → 内置工具 →「测试」：真跑 kicad-cli version + 探一次工作台 URL
    test: () => ipcRenderer.invoke('kicad:test'),
    exportAll: (sheetFiles, pcbFiles, projectFile) =>
      ipcRenderer.invoke('kicad:exportAll', sheetFiles, pcbFiles, projectFile),
  },
  fs: {
    readTree: (rootDir, opts) => ipcRenderer.invoke('fs:readTree', rootDir, opts || {}),
    listDir: (dir) => ipcRenderer.invoke('fs:listDir', dir),
    readFileHead: (filePath, maxBytes) => ipcRenderer.invoke('fs:readFileHead', filePath, maxBytes),
    readDataUrl: (filePath, opts) => ipcRenderer.invoke('fs:readDataUrl', filePath, opts || {}),
    stat: (p) => ipcRenderer.invoke('fs:stat', p),
  },
  search: {
    // 全局内容搜索：一次查询同时命中原理图 / PCB / 软件区文本
    query: (payload) => ipcRenderer.invoke('search:query', payload),
  },
  clipboard: {
    write: (text) => ipcRenderer.invoke('clipboard:write', text),
  },
  // 侧栏 AI Agent：引擎是主进程托管的 MiMoCode（源码在仓库 Mimo-Code/ 下）
  mimo: {
    status: () => ipcRenderer.invoke('mimo:status'),
    start: (opts) => ipcRenderer.invoke('mimo:start', opts || {}),
    stop: () => ipcRenderer.invoke('mimo:stop'),
    restart: (opts) => ipcRenderer.invoke('mimo:restart', opts || {}),
    ping: () => ipcRenderer.invoke('mimo:ping'),
    info: () => ipcRenderer.invoke('mimo:info'),
    openPath: (target) => ipcRenderer.invoke('mimo:openPath', target),
    providers: () => ipcRenderer.invoke('mimo:providers'),
    recentModels: () => ipcRenderer.invoke('mimo:recentModels'),
    sessions: (dir) => ipcRenderer.invoke('mimo:sessions', dir),
    newSession: (opts) => ipcRenderer.invoke('mimo:newSession', opts || {}),
    sessionDelete: (id, dir) => ipcRenderer.invoke('mimo:sessionDelete', id, dir),
    sessionSetPermission: (id, rules, dir) => ipcRenderer.invoke('mimo:sessionSetPermission', id, rules, dir),
    history: (id, dir) => ipcRenderer.invoke('mimo:history', id, dir),
    send: (payload) => ipcRenderer.invoke('mimo:send', payload || {}),
    modelCapabilities: (payload) => ipcRenderer.invoke('mimo:modelCapabilities', payload || {}),
    abort: (id, dir) => ipcRenderer.invoke('mimo:abort', id, dir),
    permissionReply: (id, response, dir) => ipcRenderer.invoke('mimo:permissionReply', id, response, dir),
    permissionList: (dir) => ipcRenderer.invoke('mimo:permissionList', dir),
    // AI 设置：凭据（key 只往主进程送，从不回传）/ 技能 / 约束 / 项目工作区
    authState: () => ipcRenderer.invoke('mimo:authState'),
    setAuth: (payload) => ipcRenderer.invoke('mimo:setAuth', payload || {}),
    clearAuth: (provider) => ipcRenderer.invoke('mimo:clearAuth', provider),
    skills: () => ipcRenderer.invoke('mimo:skills'),
    globalConstraints: () => ipcRenderer.invoke('mimo:globalConstraints'),
    setGlobalConstraints: (text) => ipcRenderer.invoke('mimo:setGlobalConstraints', text),
    // 引擎配置（mimocode.jsonc）：读 GET /global/config、写 PATCH /global/config（引擎侧热重载）
    configGet: () => ipcRenderer.invoke('mimo:configGet'),
    configSet: (payload) => ipcRenderer.invoke('mimo:configSet', payload || {}),
    agents: () => ipcRenderer.invoke('mimo:agents'),
    projectWorkspace: (payload) => ipcRenderer.invoke('mimo:projectWorkspace', payload || {}),
    // 主进程订阅引擎 /event 后的推送（流式回答、会话状态）
    onEvent: (handler) => on('mimo:event', handler),
    onState: (handler) => on('mimo:state', handler),
    onLog: (handler) => on('mimo:log', handler),
  },
  marketplace: {
    status: () => ipcRenderer.invoke('marketplace:status'),
    search: (query, opts) => ipcRenderer.invoke('marketplace:search', query, opts || {}),
    installed: () => ipcRenderer.invoke('marketplace:installed'),
    install: (namespace, name, version) => ipcRenderer.invoke('marketplace:install', namespace, name, version),
    uninstall: (id) => ipcRenderer.invoke('marketplace:uninstall', id),
    // 图标（远端 URL / 本机路径 → data:URL）与详情（含 README）
    icon: (ref) => ipcRenderer.invoke('marketplace:icon', ref),
    detail: (id, opts) => ipcRenderer.invoke('marketplace:detail', id, opts || {}),
  },
  vscodium: {
    detect: () => ipcRenderer.invoke('vscodium:detect'),
    start: (opts) => ipcRenderer.invoke('vscodium:start', opts),
    stop: () => ipcRenderer.invoke('vscodium:stop'),
    ensureForRoot: (root, opts) => ipcRenderer.invoke('vscodium:ensure', root, opts || {}),
    restart: (opts) => ipcRenderer.invoke('vscodium:restart', opts || {}),
    // 宿主探活（子框架失败不会冒泡到外壳，只能主动 ping）
    ping: () => ipcRenderer.invoke('vscodium:ping'),
    // 外观：颜色主题枚举/切换（设置页，磁盘直读直写，不依赖宿主进程）
    listThemes: () => ipcRenderer.invoke('vscodium:themes'),
    setTheme: (value) => ipcRenderer.invoke('vscodium:setTheme', value),
    // 在工作台里打开文件并跳到 行:列、选中搜索关键词
    // 主进程优先走「工作台桥」（扩展宿主直接 showTextDocument + selection），
    // 不可用时自动退回合成输入（见 main.js / lib/workbenchBridge.js）。
    openFileAt: (payload) => ipcRenderer.invoke('vscodium:openFileAt', payload || {}),
    // 工作台桥状态：{ ok, ready, port, ext:{ activeFile, line, col }, ext:{items} }
    bridge: () => ipcRenderer.invoke('vscodium:bridge'),
    // 工作台状态推送（主进程主动推，不用轮询）：{ ok, port, workbench:{activeFile,line,col,indent,eol,encoding,languageId} }
    onState: (handler) => on('workbench:state', handler),
    syncExt: () => ipcRenderer.invoke('vscodium:syncExt'),
    // 项目级扩展启停（用户 2026-12-10）：列已导入扩展 / 按项目集合启停（不动 code-server 进程）
    extProfiles: () => ipcRenderer.invoke('vscodium:extProfiles'),
    applyExtProfiles: (ids) => ipcRenderer.invoke('vscodium:applyExtProfiles', ids === null ? null : Array.isArray(ids) ? ids : []),
  },
  /* 设置 → 扩展：先审查（Open VSX + MS 商城都查得到才放行），再导入内置工作台（目录联接，不占空间） */
  ext: {
    scan: () => ipcRenderer.invoke('ext:scan'),
    review: (ids, force) => ipcRenderer.invoke('ext:review', ids || [], !!force),
    import: (ids) => ipcRenderer.invoke('ext:import', ids || []),
    // 一个按钮搞定：勾了的导入、以前导入但现在没勾的移除
    apply: (onIds, offIds) => ipcRenderer.invoke('ext:apply', onIds || [], offIds || []),
    remove: (ids) => ipcRenderer.invoke('ext:remove', ids || []),
  },
  vscodeWeb: {
    detect: () => ipcRenderer.invoke('vscodium:detect'),
    start: (opts) => ipcRenderer.invoke('vscodium:start', opts),
    stop: () => ipcRenderer.invoke('vscodium:stop'),
    ensureForRoot: (root, opts) => ipcRenderer.invoke('vscodium:ensure', root, opts || {}),
    restart: (opts) => ipcRenderer.invoke('vscodium:restart', opts || {}),
  },
  /* 调试上位机：Zookee（串口）/ Scopy-M2K（libiio）。数据落 <硬件工程>/EProject数据/ */
  debug: {
    status: (payload) => ipcRenderer.invoke('debug:status', payload || {}),
    zookeePorts: () => ipcRenderer.invoke('debug:zookeePorts'),
    zookeeSelftest: () => ipcRenderer.invoke('debug:zookeeSelftest'),
    zookeeConnect: (payload) => ipcRenderer.invoke('debug:zookeeConnect', payload || {}),
    zookeeDisconnect: () => ipcRenderer.invoke('debug:zookeeDisconnect'),
    zookeeStatus: () => ipcRenderer.invoke('debug:zookeeStatus'),
    zookeeRead: (payload) => ipcRenderer.invoke('debug:zookeeRead', payload || {}),
    zookeeSet: (payload) => ipcRenderer.invoke('debug:zookeeSet', payload || {}),
    zookeeSend: (hex) => ipcRenderer.invoke('debug:zookeeSend', hex),
    zookeeReadRaw: (payload) => ipcRenderer.invoke('debug:zookeeReadRaw', payload || {}),
    zookeeMonitor: (onOff) => ipcRenderer.invoke('debug:zookeeMonitor', !!onOff),
    onZookeeEvent: (handler) => on('debug:zookeeEvent', handler),
    m2kScan: () => ipcRenderer.invoke('debug:m2kScan'),
    m2kTree: (payload) => ipcRenderer.invoke('debug:m2kTree', payload || {}),
    m2kRead: (payload) => ipcRenderer.invoke('debug:m2kRead', payload || {}),
    m2kAttr: (payload) => ipcRenderer.invoke('debug:m2kAttr', payload || {}),
    m2kWrite: (payload) => ipcRenderer.invoke('debug:m2kWrite', payload || {}),
    m2kCapture: (payload) => ipcRenderer.invoke('debug:m2kCapture', payload || {}),
    m2kCommand: (payload) => ipcRenderer.invoke('debug:m2kCommand', payload || {}),
    m2kLaunch: () => ipcRenderer.invoke('debug:m2kLaunch'),
    m2kSelfcheck: () => ipcRenderer.invoke('debug:m2kSelfcheck'),
    saveWave: (payload) => ipcRenderer.invoke('debug:saveWave', payload || {}),
    saveVoltage: (payload) => ipcRenderer.invoke('debug:saveVoltage', payload || {}),
    saveComm: (payload) => ipcRenderer.invoke('debug:saveComm', payload || {}),
    listRecords: (payload) => ipcRenderer.invoke('debug:listRecords', payload || {}),
    readRecord: (payload) => ipcRenderer.invoke('debug:readRecord', payload || {}),
    openDataDir: (payload) => ipcRenderer.invoke('debug:openDataDir', payload || {}),
  },
  /* 硬件区：AI 自动解析原理图 + PCB（解析产物在 <硬件工程>/EProject数据/AI解析/） */
  aiParse: {
    files: (hwRoot) => ipcRenderer.invoke('aiParse:files', hwRoot),
    status: (hwRoot) => ipcRenderer.invoke('aiParse:status', hwRoot),
    result: (hwRoot) => ipcRenderer.invoke('aiParse:result', hwRoot),
    analyze: (payload) => ipcRenderer.invoke('aiParse:analyze', payload || {}),
    reveal: (target) => ipcRenderer.invoke('aiParse:reveal', target),
    onProgress: (handler) => on('aiParse:progress', handler),
  },
  launch: {
    detect: () => ipcRenderer.invoke('launch:detect'),
    reveal: (target) => ipcRenderer.invoke('launch:reveal', target),
    openPath: (target) => ipcRenderer.invoke('launch:openPath', target),
    runCommand: (cwd, command) => ipcRenderer.invoke('launch:runCommand', cwd, command),
    onLog: (handler) => on('launch:log', handler),
  },
  app: {
    info: () => ipcRenderer.invoke('app:info'),
    onGpuLost: (cb) => on('shell:gpu-lost', cb),
    openUserData: () => ipcRenderer.invoke('app:openUserData'),
    openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  },
  // 快捷键：默认值/条目/内置键/合法性校验 + 主进程拦到的按键（焦点在 VSCodium 里也生效）
  shortcuts: {
    defaults: shortcuts.DEFAULTS,
    actions: shortcuts.ACTIONS,
    builtin: shortcuts.BUILTIN,
    normalize: (combo) => shortcuts.normalizeCombo(combo),
    isValid: (combo) => shortcuts.isValidCombo(combo),
    onFire: (handler) => on('shortcut:fire', handler),
    onMouse: (handler) => on('shortcut:mouse', handler),
    setZones: (zones) => ipcRenderer.invoke('shortcuts:setZones', zones),
    getZone: () => ipcRenderer.invoke('shortcuts:getZone'),
  },
  win: {
    minimize: () => ipcRenderer.invoke('win:minimize'),
    maximize: () => ipcRenderer.invoke('win:maximize'),
    close: () => ipcRenderer.invoke('win:close'),
    isMaximized: () => ipcRenderer.invoke('win:isMaximized'),
    onState: (handler) => on('win:state', handler),
  },
  /* AI 弹窗互斥：打开时向主进程声明，主进程通知其他窗口关闭自己的 AI 弹窗 */
  aiPop: {
    claim: () => ipcRenderer.send('ai-pop:claim'),
    onCloseOthers: (handler) => on('ai-pop:close-others', handler),
  },
});
