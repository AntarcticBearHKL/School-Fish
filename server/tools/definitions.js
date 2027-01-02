'use strict';

// Built-in tool catalog. Overlapping names use OMO's definitions.

function fn(name, description, properties = {}, required = []) {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: {
        type: 'object',
        properties,
        ...(required.length ? { required } : {}),
      },
    },
  };
}

const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'number', description });
const bool = (description) => ({ type: 'boolean', description });
const obj = (description) => ({ type: 'object', description });
const arr = (description, items) => ({
  type: 'array',
  description,
  ...(items ? { items } : {}),
});

const SHELL = fn(
  'shell',
  'Execute one or more shell commands in parallel in the project workspace and return each command\'s stdout, stderr, and exit code unchanged. ' +
    'Put all independent commands into `commands` in one call: they run concurrently and are equivalent to separate shell calls. Commands in the same call must be independent; keep dependent commands sequential. ' +
    'On Windows commands run through the configured shell (default Git Bash; cmd.exe / PowerShell / custom can be selected in Settings). ' +
    'Every process tree still running from a shell command is tracked per Block and automatically terminated when the Block reaches any terminal state (done, error, cancelled, paused or deleted); only background_start / background_adopt services are exempt. If a service must outlive the Block, start it with background_start. ' +
    'When the commands run longer than timeoutMs (default 120000; 0 disables), execution pauses and asks the user whether to continue waiting instead of failing or killing the commands. There is no hardcoded maximum timeout. workdir and timeoutMs apply to every command in the call.',
  {
    commands: {
      type: 'array',
      items: { type: 'string' },
      minItems: 1,
      description: 'Shell command strings to execute in parallel. Pass all independent commands in this array in one call; each command runs like a separate shell call.',
    },
    workdir: str('Working directory (applies to every command)'),
    timeoutMs: num('Timeout in milliseconds before asking whether to continue waiting (applies to all commands; default 120000; 0 disables)'),
  },
  ['commands']
);

const READ = fn(
  'read',
  'Read the contents of a file. Supports text files. For text files, output is truncated to 2000 lines or 50KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.',
  {
    path: str('Path to the file to read (relative or absolute)'),
    offset: num('Line number to start reading from (1-indexed)'),
    limit: num('Maximum number of lines to read'),
  },
  ['path']
);

const EDIT = fn(
  'edit',
  'Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.',
  {
    path: str('Path to the file to edit (relative or absolute)'),
    edits: arr('One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.', {
      type: 'object',
      properties: {
        oldText: str('Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.'),
        newText: str('Replacement text for this targeted edit.'),
      },
      required: ['oldText', 'newText'],
    }),
  },
  ['path', 'edits']
);

const WRITE = fn(
  'write',
  'Write content to a file. Creates the file if it doesn\'t exist, overwrites if it does. Automatically creates parent directories.',
  {
    path: str('Path to the file to write (relative or absolute)'),
    content: str('Content to write to the file'),
  },
  ['path', 'content']
);

const WEBFETCH = fn(
  'webfetch',
  'Fetch content from an HTTP or HTTPS URL and return it as text, markdown, or HTML. Markdown is the default.',
  {
    url: str('The HTTP or HTTPS URL to fetch'),
    format: { type: 'string', enum: ['text', 'markdown', 'html'] },
    timeout: num('Timeout in seconds (1-120, default 30)'),
  },
  ['url']
);

const WEBSEARCH = fn(
  'websearch',
  'Search the public web using a randomly chosen built-in free provider (TinyFish, Tavily, Exa, Firecrawl, Parallel) with automatic failover to the next provider. Use for current events, facts you are unsure about, or anything beyond training data.',
  {
    query: str("Search query, in the user's language if appropriate"),
    max_results: num('How many results to return (1-8)'),
  },
  ['query']
);

const BACKGROUND_START = fn(
  'background_start',
  'Start a sustained project background service (dev server, watcher, npm run dev, a server that must stay up) and return immediately with its id, note and running state. ' +
    'This is the only tool category allowed to outlive the Block that started it: background services are exempt from terminal Block process cleanup and stay alive until background_stop or natural exit. ' +
    'Limits: at most 8 running background services per project; use it only for genuine long-running services, never for temporary browser verification pages or one-off finite commands. ' +
    'The command must stay in the foreground; do not pass a launcher that daemonizes and exits, or the resulting service will not be tracked. Every call requires a short note. The service is listed in the project background list; only its creator can stop it. For a service that is already running, use background_adopt.',
  {
    command: str('Foreground shell command to run as a persistent service'),
    note: str('Short note describing what this background service is for'),
    workdir: str('Working directory (defaults to the project directory)'),
  },
  ['command', 'note']
);
const BACKGROUND_LIST = fn(
  'background_list',
  "List the project's background services with id, running state, note, creator and command.",
  {}
);
const BACKGROUND_STOP = fn(
  'background_stop',
  'Stop a background service by id. Only its creator can stop it.',
  { id: str('Background service id') },
  ['id']
);
const BACKGROUND_ADOPT = fn(
  'background_adopt',
  'Adopt an already-running process as a managed background service. Use this when a server was started outside Too Many Fish or before the current Too Many Fish session. Requires the process id and a short note. ' +
    'Limits: at most 8 running background services per project; adopting a PID releases it (and its descendants) from Block shell-child cleanup so it is allowed to survive after the Block finishes. The process then appears in background_list and can be stopped with background_stop.',
  {
    pid: num('Process id to adopt'),
    note: str('Short note describing what this service is for'),
    port: num('Listening port for reference, optional'),
    command: str('Command line for display/restart, optional'),
    workdir: str('Working directory for display/restart, optional'),
  },
  ['pid', 'note']
);

const MOUSE = fn(
  'mouse',
  'Control the real Windows mouse. Coordinates are physical screen pixels. Use position to read the cursor, move to place it, click or double-click, drag from one point to another, and scroll. This operates the actual desktop, not a browser page.',
  {
    action: {
      type: 'string',
      enum: ['position', 'move', 'click', 'drag', 'scroll'],
      description: 'What to do with the mouse',
    },
    x: num('Screen X for move, click or drag start'),
    y: num('Screen Y for move, click or drag start'),
    to_x: num('Drag end X'),
    to_y: num('Drag end Y'),
    button: {
      type: 'string',
      enum: ['left', 'right', 'middle'],
      description: 'Click button (default left)',
    },
    count: num('Click count, 1-3 (default 1)'),
    duration_ms: num('Drag duration in milliseconds (default 350)'),
    delta: num('Wheel delta; positive scrolls up, negative down (default 120)'),
  },
  ['action']
);
const CHROME = fn(
  'chrome',
  'Control the shared, project-level Chrome or Edge window over the DevTools Protocol, without Playwright. ' +
    'Use only when the task actually requires browser/page verification (for static reading use webfetch instead). ' +
    'Limits: Too Many Fish manages ONE shared browser per project; port/profile are not configurable. ' +
    'Each Block may keep at most 3 tabs — opening another tab automatically closes the oldest tab owned by that Block. ' +
    'Tabs opened or used by a Block are closed automatically when the Block reaches any terminal state (done, error, cancelled, paused or deleted); the shared browser process is closed automatically once no active Block owns a tab. Never rely on Chrome or its tabs surviving the Block. ' +
    'Use launch/open to start with the shared profile and remote debugging, then ' +
    'tabs, activate, read, screenshot, click, type, press, eval, wait, console, network, devtools, ' +
    'navigate, back, forward, reload, stop, close and status. ' +
    'read extracts visible text, HTML, headings, links or form fields; click and type use real input events; ' +
    'console and network show what the page is doing; devtools opens the DevTools frontend for the active tab. ' +
    'close target "tab" (default) closes one tab; target "browser" closes the whole shared browser immediately. ' +
    'Coordinates for click are CSS pixels in the page viewport. Chrome is visible by default; headless is optional.',
  {
    action: {
      type: 'string',
      enum: [
        'launch',
        'open',
        'tabs',
        'activate',
        'read',
        'screenshot',
        'click',
        'type',
        'press',
        'eval',
        'wait',
        'console',
        'network',
        'devtools',
        'navigate',
        'back',
        'forward',
        'reload',
        'stop',
        'close',
        'status',
      ],
      description: 'What to do',
    },
    url: str('URL to open or navigate to; accepts http(s), file, localhost:port or a bare domain'),
    tabId: str('Target tab id, id prefix, URL fragment or title fragment; defaults to the active tab'),
    selector: str('CSS selector for read, click, type, screenshot or wait'),
    text: str('Text to type, or text to wait for'),
    expression: str('JavaScript expression for eval'),
    x: num('Viewport X for click when no selector is given'),
    y: num('Viewport Y for click when no selector is given'),
    button: {
      type: 'string',
      enum: ['left', 'right', 'middle'],
      description: 'Mouse button for click (default left)',
    },
    clickCount: num('Click count 1-3 (default 1)'),
    key: str(
      'Key for press: Enter, Tab, Escape, Backspace, Delete, arrows, PageUp, PageDown, Home, End, Space, F5, F12 or a single character'
    ),
    modifiers: arr('Modifier keys for press, e.g. ["ctrl","shift"]', { type: 'string' }),
    mode: {
      type: 'string',
      enum: ['text', 'html', 'summary', 'links', 'forms'],
      description: 'What read returns (default text)',
    },
    maxChars: num('Maximum characters returned by read or eval'),
    format: {
      type: 'string',
      enum: ['png', 'jpeg'],
      description: 'Screenshot format (default png)',
    },
    quality: num('JPEG quality 1-100 (default 82)'),
    fullPage: bool('Capture the full scrollable page'),
    path: str('Screenshot output path; defaults to the project .tmf/screenshots cache'),
    timeoutMs: num('Wait timeout for open, navigate or wait (default 10000 or 5000)'),
    waitFor: {
      type: 'string',
      enum: ['selector', 'text', 'url'],
      description: 'What wait should wait for',
    },
    state: {
      type: 'string',
      enum: ['attached', 'visible', 'hidden'],
      description: 'Selector state for wait (default visible)',
    },
    level: {
      type: 'string',
      enum: ['all', 'error', 'warning', 'info', 'log'],
      description: 'Console level filter',
    },
    limit: num('Maximum console entries or network requests (default 50, max 200)'),
    filter: str('Only network requests whose URL contains this text'),
    clear: bool('Clear captured console/network entries after reading, or clear the field before typing'),
    target: {
      type: 'string',
      enum: ['tab', 'browser'],
      description: 'What close should close: tab (default, one tab) or browser (whole shared browser)',
    },
    newWindow: bool('Open a new window instead of a new tab'),
    devtools: bool('Open DevTools for the active tab, or auto-open them when launching'),
    headless: bool('Launch Chrome headless (default false; visible Chrome is easier to debug)'),
    channel: {
      type: 'string',
      enum: ['chrome', 'edge'],
      description: 'Browser to launch (default chrome)',
    },
    width: num('Launch window width'),
    height: num('Launch window height'),
    waitForLoad: bool('Wait for document readyState complete after open (default true)'),
    ignoreCache: bool('Reload with a cache bypass'),
    awaitPromise: bool('Await promises returned by eval (default true)'),
    waitMs: num('Milliseconds to wait after click, type or press'),
    submit: bool('Press Enter after typing'),
  },
  ['action']
);
const QUESTION = fn(
  'question',
  'Ask the user one or more questions. Choose blocking for a critical question only the user can answer: it waits forever and never times out. Choose timed for a non-critical preference or detail: the timer measures user inactivity, every interaction resets it, and when it expires you must continue with your best judgment. Up to five questions; options are optional.',
  {
    questions: arr('Questions to ask', {
      type: 'object',
      properties: {
        question: str('Complete question text'),
        header: str('Very short label'),
        options: arr('Available choices', {
          type: 'object',
          properties: {
            label: str('Display text'),
            description: str('Explanation of the choice'),
          },
          required: ['label'],
        }),
        multiple: bool('Allow selecting more than one choice'),
      },
      required: ['question', 'header'],
    }),
    mode: {
      type: 'string',
      enum: ['blocking', 'timed'],
      description:
        'blocking waits forever for an answer; timed proceeds after the user is inactive for timeoutSeconds',
    },
    timeoutSeconds: num(
      'Timed mode inactivity timeout in seconds, 15-3600; every user interaction resets it. Ignored for blocking.'
    ),
  },
  ['questions']
);

const OPENCODE = [
  SHELL,
  READ,
  EDIT,
  WRITE,
  WEBFETCH,
  WEBSEARCH,
  MOUSE,
  CHROME,
  QUESTION,
];

const OMO = [
  BACKGROUND_START,
  BACKGROUND_LIST,
  BACKGROUND_STOP,
  BACKGROUND_ADOPT,
];

const KNOWLEDGE_TOOLS = [
  fn(
    'dispatch_tasks',
    'Split the current orchestration task into parallel Worker subtasks and dispatch them in one batch. After this call the current node finishes immediately; the system creates a parallel task node with at least one subtask. When every subtask is done, a result-synthesis node (an orchestrator at the top level) is created automatically to receive the packed results. Each subtask gets its own worktree/branch forked from the current branch and inherits the context of the current node\'s chain. Use goalIds to link tasks to the goal(s) your chain claimed on the project-shared goal board, and dependsOn (1-based task indexes or titles within this batch) to enforce ordering: dependent tasks wait for their prerequisites, start from the prerequisite branch, and only run after it is done. goalIds must reference real goals of this project; you only need to cover the goal(s) you claimed. Subtasks should have independent responsibilities and avoid editing the same files at the same time.',
    {
      tasks: arr('List of subtasks to dispatch (at least 1, no upper limit). Each entry is a self-contained task description; subtasks also inherit the context of the parent node\'s chain.', {
        type: 'object',
        properties: {
          title: str('Short subtask title (optional, used as the child card title)'),
          input: str('Complete subtask instructions (goal, scope, files involved, acceptance criteria, and caveats)'),
          goalIds: arr('Optional goal ids from goal_board that this task advances', { type: 'string' }),
          dependsOn: arr('Optional prerequisite tasks in this batch: 1-based task indexes or exact task titles; the task starts only after all prerequisites are done', { type: ['integer', 'string'] }),
        },
        required: ['input'],
      }),
    },
    ['tasks']
  ),
  fn(
    'goal_board',
    'Read and update the project-shared goal board. All chains in all workspaces of a project see and share the same board. Every raw requirement automatically gets an open "Analyze Requirement" goal under it; any chain may claim that goal, decompose the requirement into more goals with add_goals (new goals appear under the requirement and in the flat goals list), and complete the analysis goal. Goals are the work units: chains look at the board themselves and claim one open goal with claim_goal, implement it (use dispatch_tasks for implementation), and finish it with complete_goal. Frontend design happens before splitting goals: while handling "Analyze Requirement", call design_create then design_review (a blocking review tab in the design browser); iterate design_update + design_review until the user closes the tab, then add the implementation goals and complete the analysis goal. Do not create design goals (never pass design=true); goals with unfinished dependencies cannot be claimed. When decomposing, apply minimal functional slicing and set testBundle on every implementation goal: goals that must be built, merged and tested together share the exact same testBundle value; independently testable goals use distinct values. A test bundle is locked to the workspace of the first claiming chain (shown as testBundleWorkspaceId); heartbeat only offers bundle goals to chains in that workspace, and claim_goal rejects claims from other workspaces so the workspace Main Chain can merge and test the bundle together. When all goals of a requirement are done, the requirement is marked done automatically; adding a new goal to a done requirement reopens it. Actions: "list" returns the whole project board plus your chain id and your claimed goals; "claim_goal" atomically claims an open goal for your chain; "release_goal" releases a goal you claimed; "complete_goal" marks your claimed goal done (optional progressNote/note); "add_goals" adds goals under a requirement (defaults to the requirement of your currently claimed goal) with testBundle per goal; "update_goal"/"update_goals" update goal fields including testBundle; "update_requirement"/"mark_requirement" update raw requirement fields.',
    {
      action: { type: 'string', enum: ['list', 'claim_goal', 'release_goal', 'complete_goal', 'add_goals', 'update_goal', 'update_goals', 'update_requirement', 'mark_requirement'], description: 'Board action (default list)' },
      goals: arr('For add_goals: list of goals to add', {
        type: 'object',
        properties: {
          title: str('Short decoupled goal title'),
          description: str('What must be achieved, scope and acceptance criteria'),
          rawRequirementId: str('Optional raw requirement id this goal decomposes'),
          testBundle: str('Test package name for this goal. Required for implementation goals: goals that must be tested together must use the exact same testBundle value; independently testable goals use distinct values. Omit for pure analysis/planning goals.'),
          dependsOn: arr('Optional goal ids this goal depends on', { type: 'string' }),
          priority: num('Optional priority (higher first)'),
          progress: num('Optional initial progress 0-100'),
          progressNote: str('Optional initial progress analysis note'),
        },
        required: ['title'],
      }),
      updates: arr('For update_goals: list of goal updates', {
        type: 'object',
        properties: {
          goalId: str('Goal id to update'),
          status: { type: 'string', enum: ['open', 'doing', 'done', 'blocked', 'cancelled'] },
          progress: num('Implementation progress 0-100'),
          progressNote: str('Analysis conclusion for this goal based on merged task results'),
          title: str('Optional new title'),
          description: str('Optional new description'),
          testBundle: str('Optional new test bundle name (empty string clears it)'),
          dependsOn: arr('Optional goal ids this goal depends on', { type: 'string' }),
          priority: num('Optional priority (higher first)'),
        },
        required: ['goalId'],
      }),
      title: str('Single goal title for add_goals, or new title for update_goal'),
      description: str('Goal description'),
      rawRequirementId: str('Raw requirement id for add_goals (defaults to the requirement of your claimed goal)'),
      testBundle: str('Test package name for a single goal added with add_goals, or new testBundle for update_goal'),
      goalId: str('Goal id for claim_goal / release_goal / complete_goal / update_goal'),
      note: str('Completion note for complete_goal'),
      requirementId: str('Raw requirement id for update_requirement / mark_requirement'),
      completionNote: str('Requirement completion assessment note for update_requirement'),
      status: { type: 'string', description: 'Goal status (open/doing/done/blocked/cancelled) or raw requirement status (pending/planned/doing/done/cancelled)' },
      progress: num('Goal implementation progress 0-100 for update_goal'),
      progressNote: str('Goal progress analysis note for update_goal'),
      dependsOn: arr('Goal ids this goal depends on', { type: 'string' }),
      priority: num('Optional priority (higher first)'),
    }
  ),
  fn(
    'send_report',
    'Send a completion report to the user. Use this when a requirement is judged complete (after all its goals are done and verified). The report is saved and shown to the user immediately. Pass requirementId to link the report to a raw requirement and mark that requirement done (this is what ends its goal loop). If the requirement is not actually complete yet, do NOT call send_report; add more goals with goal_board instead.',
    {
      title: str('Short report title shown to the user'),
      content: str('Complete Markdown completion report: what was done, evidence, verification results, remaining issues'),
      requirementId: str('Raw requirement id this report completes (marks the requirement done)'),
      completionNote: str('Optional short completion assessment note for the requirement'),
    },
    ['title', 'content']
  ),
];

const DESIGN_TOOLS = [
  fn(
    'design_create',
    'Create version 1 of an HTML frontend design. Can be called from any running node working on UI; no design goal is needed. Store a complete self-contained HTML document (inline CSS/JS) that works standalone; never dump the HTML into chat. The design automatically opens in a new tab of the right-panel design browser. Afterwards call design_review to let the user review and annotate it; design_review blocks this node until the user sends feedback or closes the tab. If a key product or visual decision is ambiguous, call the question tool first and incorporate the answer.',
    {
      title: str('Optional short design title used in design lists (the review window shows only your HTML)'),
      spec: str('Design specification / contract: layout, screens, interactions, states, visual rules and acceptance notes'),
      html: str('Complete self-contained HTML document with inline CSS/JS'),
      note: str('Optional version note describing this design iteration'),
      requirementId: str('Optional raw requirement id this design belongs to; defaults to the requirement of your currently claimed goal'),
    },
    ['html']
  ),
  fn(
    'design_update',
    'Create a new version of an existing HTML design, typically after design_review returned feedback. Pass designId (or rely on the design linked to your current chain/task), baseVersion equal to the current latest version from design_get/design_review, and the complete revised self-contained HTML. Each version is kept immutably; the latest version is the design contract implementation follows. After updating call design_review again to return the new version to the user unless the user already closed the review window.',
    {
      designId: str('Design id from design_get/design_create/design_review; optional when your current task already points to one design'),
      baseVersion: num('Current latest version number from design_get or design_review; must match or the update is rejected'),
      html: str('Complete revised self-contained HTML document with inline CSS/JS'),
      title: str('Optional new design title'),
      spec: str('Optional updated design specification / contract'),
      note: str('Optional note describing what changed in this version'),
    },
    ['baseVersion', 'html']
  ),
  fn(
    'design_review',
    'Open the blocking HTML design review for the user in the design browser tab. This node pauses (waiting) until the user sends feedback or closes the tab, while other chains keep working. Inside the HTML page the user can switch versions; Ctrl+Left drag starts the brush and enters persistent drawing mode where plain left drag keeps drawing; typing a comment and pressing Enter adds one screenshot + strokes annotation; Ctrl+Right click adds a standalone requirement; Ctrl+Enter (or Send) sends all queued feedback immediately. Returns JSON: {ok, action: "feedback"|"closed", designId, version, latestVersion, instruction, annotations:[...], screenshots:[...]}; standalone requirements are in instruction, drawing annotations include comment with screenshots attached as images in the next user message. On "feedback": inspect the annotations and screenshots, call design_update with baseVersion, then call design_review again. On "closed": apply any final instruction/annotations with design_update if present, then continue your task (for example split implementation goals); do not reopen the review unless you have new work for the user to review.',
    {
      designId: str('Design id to review; optional when the current task/chain already points to a design'),
      version: num('Version to show initially; defaults to the latest version'),
    }
  ),
  fn(
    'design_get',
    'Read a frontend design: metadata, status, spec, review history (instructions and annotations), version list, and nodeIds of ALL participating design nodes. Returns one version HTML at a time in chunks: by default the latest version; pass version to choose a version and htmlOffset/htmlLimit to continue when htmlComplete is false (start with htmlOffset 0). Use designId or requirementId; otherwise the design linked to the current task/chain is used. Any Agent can inspect each participating design node itself with work_get (summary/facts/result/ask/process) — no separate context pack is generated.',
    {
      designId: str('Design id; optional when the current task/chain is linked to a design'),
      requirementId: str('Raw requirement id to read its latest design'),
      version: num('Optional version number whose HTML to read; defaults to the latest version'),
      includeHtml: bool('Include the selected version HTML chunk (default true); set false for metadata/reviews/nodeIds only'),
      htmlOffset: num('Character offset into the selected version HTML (default 0); use htmlNextOffset from the previous result to read more'),
      htmlLimit: num('Maximum HTML characters to return (1000-45000, default 36000)'),
    }
  ),
  fn(
    'design_list',
    'List frontend designs in the current project with status (open / in_review / closed), latest version, requirementId, active review state, participating nodeIds and review count. Filter by requirementId or status. Use design_get to read HTML and full details.',
    {
      requirementId: str('Optional raw requirement id filter'),
      status: { type: 'string', enum: ['open', 'in_review', 'closed'], description: 'Optional design status filter' },
    }
  ),
];

const WORK_MEMORY_TOOLS = [
  fn(
    'work_search',
    'Search the project knowledge base (every historical Block\'s reviewed summary, facts, keywords, result and asks). Returns candidate Blocks with blockId, title, summary, facts, keywords, reviewed/reviewCount, knowledgeTime, summary token count, status, branch, score, and archived flag. Knowledge is temporal: when facts conflict, trust the newer knowledgeTime (later Block) over older Blocks. Then use work_get to choose: mode="summary" for the summary, mode="facts" for all factual items, mode="keywords" for search keywords, mode="result" for the Block\'s full reply content, or mode="ask" to have an LLM answer your questions from the whole Block.',
    {
      query: str('Search query or keywords describing the historical work you are looking for'),
      limit: num('Number of candidates to return (1-20, default 5)'),
      scope: { type: 'string', enum: ['project', 'all'], description: 'Search scope: project (default, current project) or all (all projects)' },
      include_archived: bool('Include archived Blocks (default true)'),
    },
    ['query']
  ),
  fn(
    'work_get',
    'Read a historical Block found by work_search. mode="summary" returns the Block\'s one-paragraph summary of what it did; mode="facts" returns every factual item extracted from the Block; mode="keywords" returns the extracted search keywords; mode="result" returns the Block\'s complete final reply; mode="ask" sends the full Block content (input, work process, tool calls and results, final result) plus the questions to an LLM and returns its answer directly as the tool result; mode="process" pages through the complete local work transcript (debugging). For ask, questions may be a list of questions or newline-separated question text.',
    {
      blockId: str('Block ID returned by work_search or otherwise known'),
      mode: { type: 'string', enum: ['summary', 'facts', 'keywords', 'result', 'ask', 'process'], description: 'Read mode: summary (default, one-paragraph summary), facts (all factual items), keywords (search keywords), result (full reply content), ask (LLM answers questions from the whole Block), process (complete local process, paginated)' },
      questions: arr('Questions for the LLM in ask mode (answered in order)', { type: 'string' }),
      question: str('A single question or multi-line question text for ask mode (alias of questions)'),
      cursor: num('Pagination cursor (process only, default 0; pass nextCursor from the previous page to continue)'),
    },
    ['blockId']
  ),
];

const AGENT_TOOL_TOOLS = [
  fn(
    'tool_register',
    'Create or update a custom Python tool owned permanently by the current Agent. The Python file is stored in this Agent\'s tools/ directory and becomes callable by this Agent immediately (in this task and every future task); other Agents cannot call it. Use it to turn reusable knowledge, workflows or ideas learned during a task into a permanent tool. The script must read one JSON object from stdin containing the tool arguments and print the result to stdout; write errors to stderr and exit with a non-zero code to report failure. The working directory is the current workspace/worktree. `parameters` is a JSON Schema object describing the arguments (default empty object). Built-in tool names are reserved.',
    {
      name: str('Tool name: lowercase letters, digits and underscores, starting with a letter (for example parse_invoice)'),
      description: str('What the tool does and when to use it; shown to the model on every call'),
      parameters: obj('JSON Schema object for the arguments, e.g. {"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}; omit for no arguments'),
      code: str('Complete Python source code. Read JSON arguments from sys.stdin, print the result to sys.stdout, exit non-zero on error.'),
    },
    ['name', 'description', 'code']
  ),
  fn(
    'tool_list',
    'List the custom Python tools owned by the current Agent. Pass name to return that tool\'s metadata and complete Python source code.',
    {
      name: str('Optional custom tool name; when set, return its full metadata and source code'),
    }
  ),
  fn(
    'tool_delete',
    'Delete one custom Python tool owned by the current Agent.',
    {
      name: str('Custom tool name to delete'),
    },
    ['name']
  ),
];

function mergedDefinitions() {
  const byName = new Map();
  for (const definition of [
    ...OPENCODE,
    ...OMO,
    ...KNOWLEDGE_TOOLS,
    ...DESIGN_TOOLS,
    ...WORK_MEMORY_TOOLS,
    ...AGENT_TOOL_TOOLS,
  ]) {
    byName.set(definition.function.name, definition);
  }
  return [...byName.values()];
}

module.exports = {
  mergedDefinitions,
};
