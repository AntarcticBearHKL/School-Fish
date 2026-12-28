'use strict';

/*
 * Chinese display names for the built-in tool catalog and tool cards.
 * The function names stay English because they are the API contract; only the
 * text is localized for the interface.
 */

(function (root) {
const t = (name, description, params) => ({
  name,
  description,
  ...(params ? { params } : {}),
});

const TOOL_I18N = {
  shell: t('终端命令', '在项目工作目录中运行 shell 命令（Windows 默认使用 Git Bash，可在 Setting 中改为 cmd.exe / PowerShell / 自定义，均支持多行命令），原样返回 stdout、stderr 和退出码；支持工作目录和超时。不限指令类型：命令留下的整棵子进程树按 Block 追踪，Block 完成、失败、取消、暂停或删除时会自动全部终止；只有 background_start / background_adopt 启动的后台服务例外。需要跨 Block 常驻的服务请用 background_start。命令运行超过 timeoutMs（默认 120000 毫秒；0 表示不限时）时不会失败或被杀掉，而是暂停并询问用户是否继续等待；没有硬编码的超时上限。', {
    workdir: '工作目录',
    timeoutMs: '等待多久后询问是否继续（毫秒，默认 120000；0 表示不设超时）',
  }),
  webfetch: t('网页抓取', '抓取 HTTP/HTTPS 网页内容，返回文本、Markdown 或 HTML；默认 Markdown。', {
    format: '返回格式：markdown（默认）、text 或 html',
    timeout: '超时时间（秒，1-120，默认 30）',
  }),
  websearch: t('网页搜索', '随机选用内置免费搜索源（TinyFish、Tavily、Exa、Firecrawl、Parallel）搜索公开网页，失败时自动切换下一个源，适合查询最新事件、不确定的事实或训练数据之外的内容。', {
    query: '搜索内容，可使用用户的语言',
    max_results: '返回结果数量（1-8）',
  }),
  web_search: t('网页搜索', '随机选用内置免费搜索源（TinyFish、Tavily、Exa、Firecrawl、Parallel）搜索公开网页，失败时自动切换下一个源。'),
  mouse: t('鼠标控制', '控制真实的 Windows 鼠标，坐标使用物理屏幕像素，可移动、点击、双击、拖动和滚动。', {
    action: '鼠标操作：position、move、click、doubleclick、drag、scroll',
    button: '鼠标按键（默认左键）',
    count: '点击次数（1-3，默认 1）',
  }),
  chrome: t('浏览器控制', '通过 DevTools 协议控制项目级共享的 Chrome 或 Edge，不需要 Playwright；适合页面/浏览器验证，静态读取可用 webfetch。限定：每个项目只由 YAH 管理一个共享浏览器，port/profile 不可配置（传入会被忽略）；每个 Block 最多同时保留 3 个标签页，打开第 4 个会自动关闭该 Block 最早的标签页；Block 完成、失败、取消、暂停或删除时，自动关闭它打开或使用过的标签页，且当没有任何活跃 Block 持有标签页时自动关闭整个浏览器进程。close 默认只关一个标签页，target 为 browser 时立即关闭整个共享浏览器。', {
    mode: '读取内容：text（默认）、html 或 accessibility',
    target: '关闭目标：tab（默认，单个标签页）、browser（整个共享浏览器）',
    waitFor: '等待状态：selector、navigation、network 或 timeout',
    key: '按键，例如 Enter、Tab、Escape、方向键、Space、F5、F12 或单个字符',
  }),
  question: t('提问', '当需要用户做决定、选择或补充信息时，最多提出 5 个问题。blocking 用于只有用户能回答、缺失会改变结果的重要问题：永远等待，不会超时；timed 用于非关键偏好：按用户无操作时间计时，任何交互都会重置，超时后按最佳判断继续。', {
    mode: '模式：blocking 永久等待；timed 按无操作时间超时后继续',
    questions: '要提问的问题（1-5 个）',
    timeout_seconds: 'timed 模式：用户无操作多少秒后继续（15-3600，默认 300）',
    timeoutSeconds: 'timed 模式：用户无操作多少秒后继续（15-3600，默认 300）',
  }),
  background_start: t('启动后台服务', '在项目后台启动持续运行的服务（开发服务器、监听器等），立即返回 ID、备注和运行状态；不返回输出或执行结果，必须填写备注。限定：每个项目最多同时运行 8 个后台服务；只用于真正的长期服务，不要用来启动临时浏览器验证页或一次性命令。这是唯一允许在 Block 结束后继续存活的工具类别：后台服务不受 Block 终态进程清理影响，会一直运行到 background_stop 或自然退出；命令必须保持前台运行，不能传入会自我守护并立即退出的启动器。'),
  background_list: t('后台服务列表', '列出当前项目的后台服务及运行状态、备注、创建者和命令。'),
  background_stop: t('停止后台服务', '按 ID 停止项目后台服务；只有创建者可以停止。'),
  background_adopt: t('接管后台服务', '把已经在运行的进程接管为 YAH 后台服务；需要 PID 和备注，可选端口、命令和工作目录。限定：每个项目最多同时运行 8 个后台服务；接管后会将该 PID 及其子进程从 Block 的 shell 子进程清理列表中释放，因此允许它在 Block 结束后继续存活。'),
  knowledge_get: t('读取项目知识', '读取项目知识；每条包含一句话简介、完整内容、分类、标签和格式。省略 key 时返回全部条目，传入 key 时返回单条。', {
    key: '知识 key；省略时返回全部',
  }),
  knowledge_update: t('更新项目知识', '按 key 新建或修改项目知识；写入一句话简介 summary 和完整知识内容 content，可选分类、标签和格式。', {
    key: '知识 key，例如 architecture、commands、current-status',
    summary: '一句话简介，显示在知识列表里',
    content: '完整知识内容；默认 Markdown，也可以是纯文本或 JSON',
    category: '分类，例如 architecture、commands、conventions、status',
    tags: '搜索标签数组',
    format: 'markdown / text / json，默认 markdown',
    value: '旧版纯文本值或 JSON 字符串',
    data: '旧版结构化 JSON 值',
  }),
  knowledge_delete: t('删除项目知识', '按 key 删除项目知识 JSON 中的一条内容。', {
    key: '要删除的知识 key',
  }),
  work_search: t('检索工作记忆', '在当前项目的历史 Block（工作记忆）中检索以前做过的工作。返回候选 Block 的 blockId、标题、摘要、摘要 token 数、状态、分支、分数和归档标记。拿到候选后用 work_get 选择：mode="summary" 取一句话总结，mode="result" 取整个 Block 的回复内容，mode="ask" 把整个 Block 内容和你的问题交给 LLM 总结回答。', {
    query: '检索问题或关键词，描述你要找的历史工作',
    limit: '返回候选数量（1-20，默认 5）',
    scope: '检索范围：project（默认，当前项目）或 all（所有项目）',
    include_archived: '是否包含已归档 Block（默认 true）',
  }),
  work_get: t('读取历史 Block', '读取 work_search 找到的历史 Block。mode="summary" 直接返回该 Block 的一句话总结；mode="result" 直接返回该 Block 的完整回复内容；mode="ask" 把整个 Block 的完整内容（输入、工作过程、工具调用与结果、最终结果）和 questions 中的问题交给 LLM，按提示词总结后直接把 LLM 的回复作为工具结果返回；mode="process" 分页返回完整本地工作过程（调试用）。ask 参数 questions 可以是问题列表或一段按行分隔的问题文本。', {
    blockId: 'work_search 返回或已知的 Block ID',
    mode: '读取方式：summary（默认，一句话总结）、result（完整回复内容）、ask（LLM 根据整个 Block 内容回答 questions）、process（完整本地过程，分页）',
    questions: '模式为 ask 时要问 LLM 的一连串问题（按顺序回答）',
    question: '模式为 ask 时的单个问题或多行问题文本（questions 的别名）',
    cursor: '分页游标（仅 process，默认 0；继续读取时传上一页的 nextCursor）',
  }),
};


const PARAM_I18N = {
  action: '操作类型',
  awaitPromise: '等待 Promise 返回（默认 true）',
  blockId: 'Block ID',
  button: '鼠标按键（默认左键）',
  category: '分类',
  channel: '浏览器（默认 Chrome）',
  clear: '是否先清空记录或输入框',
  clickCount: '点击次数（1-3，默认 1）',
  content: '内容',
  count: '次数',
  cursor: '分页游标（默认 0）',
  data: '旧版结构化值',
  delta: '滚轮增量；正数向上，负数向下（默认 120）',
  duration_ms: '拖动时长（毫秒，默认 350）',
  expression: 'JavaScript 表达式',
  filter: '只保留 URL 包含该文本的网络请求',
  format: '格式',
  fullPage: '截取完整可滚动页面',
  headless: '无头模式启动（默认 false）',
  height: '窗口高度',
  id: 'ID',
  include_archived: '是否包含已归档 Block（默认 true）',
  key: '按键或单个字符',
  level: '日志级别过滤',
  limit: '数量上限',
  maxChars: '最多返回的字符数',
  max_results: '返回结果数量（1-8）',
  mode: '模式',
  modifiers: '组合键，例如 ["ctrl","shift"]',
  newWindow: '在新窗口打开而不是新标签页',
  note: '备注',
  pid: '进程 ID',
  port: '端口或远程调试端口',
  profile: 'Chrome 配置目录或名称',
  quality: 'JPEG 质量（1-100，默认 82）',
  query: '查询内容',
  question: '单个问题或多行问题文本',
  questions: '要提问的问题列表',
  scope: '检索范围：project（当前项目）或 all（所有项目）',
  selector: 'CSS 选择器',
  state: '选择器状态（默认可见）',
  submit: '输入后按回车',
  summary: '一句话简介',
  tabId: '标签页 ID、ID 前缀、URL 或标题片段',
  tags: '搜索标签',
  target: '操作目标',
  text: '文本',
  timeout: '超时时间（毫秒）',
  timeoutMs: '最长等待时间（毫秒）',
  timeoutSeconds: '超时时间（秒）',
  timeout_seconds: '超时时间（秒）',
  to_x: '拖动终点 X',
  to_y: '拖动终点 Y',
  url: 'URL',
  value: '旧版纯文本值',
  waitFor: '等待目标',
  waitForLoad: '打开后等待页面加载完成（默认 true）',
  waitMs: '操作后等待毫秒数',
  width: '窗口宽度',
  workdir: '工作目录',
  x: 'X 坐标',
  y: 'Y 坐标',
};

const TYPE_I18N = {
  string: '文本',
  number: '数字',
  boolean: '布尔',
  object: '对象',
  array: '数组',
  null: '空值',
};

function toolDisplayName(name) {
  return String(name || '');
}

function toolDisplayDescription(name, fallback = '') {
  return (
    TOOL_I18N[String(name || '')]?.description ||
    String(fallback || '')
  );
}

function toolParamDescription(name, paramName) {
  const key = String(name || '');
  return (
    TOOL_I18N[key]?.params?.[paramName] ||
    PARAM_I18N[paramName] ||
    ''
  );
}

function toolTypeLabel(type) {
  return TYPE_I18N[String(type || '')] || String(type || '');
}

const api = {
  TOOL_I18N,
  PARAM_I18N,
  toolDisplayName,
  toolDisplayDescription,
  toolParamDescription,
  toolTypeLabel,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = api;
}
if (root) {
  Object.assign(root, api);
}
})(typeof window !== 'undefined' ? window : null);
