'use strict';

// Static agent definitions shared by seeding, migrations, the HTTP API and
// runtime prompt building. Skills themselves live in the database per agent;
// these three prompts are mandatory for every agent and can never be removed.

const WORKER_TOOLS = [
  'shell', 'webfetch', 'web_search', 'websearch', 'question', 'chrome', 'mouse',
  'background_start', 'background_list', 'background_stop', 'background_adopt',
  'knowledge_get', 'knowledge_update', 'knowledge_delete', 'dispatch_tasks',
  'work_search', 'work_get',
];

// Per-Agent fixed summary Skill. It is seeded as a required Skill owned by the
// Agent and cannot be deleted; the async Block summary round uses the Skill of
// the Agent that produced the Block.
function summarySkillIdFor(agentId = 'worker') {
  return `agent.${String(agentId || 'worker').trim() || 'worker'}.work-summary`;
}

function isSummarySkillId(id) {
  return /\.work-summary$/.test(String(id || ''));
}

const SUMMARY_SKILL = {
  id: summarySkillIdFor('worker'),
  name: '工作摘要',
  description: 'Block 完成后异步生成一段工作摘要，供链上下文和 Block 检索使用',
  content: [
    '你是 YAH 的 Block 工作摘要器。根据这个 Block 的任务输入、完整工作过程和最终结果，写一段供后续节点检索和继续工作使用的摘要。',
    '只输出一段高信息密度的话，不要标题、列表、代码块围栏或额外解释。长度由你根据任务复杂度自行决定，但不要堆砌过程细节。',
    '必须保留仍然有用的信息：这个 Block 的目标；实际完成了什么（改动、提交、分支与合回状态、验证结果）；关键决策及原因；相关文件路径、符号名、命令、错误原文、URL、ID 等精确标识；未解决的问题、风险和下一步。',
    '不要写与后续无关的客套话和重复背景，不要复述系统/Agent 提示词、环境说明或工具定义，不要猜测对话中没有依据的内容。',
  ],
};

// Execution rules and output format used to be injected invisibly by the
// engine. They now live in the Worker agent prompt so the user can read and
// edit every rule that is sent to the model.
const WORKER_AGENT_PROMPT_APPEND = [
  '## 执行约定',
  '- 每个新节点创建时已自动分配独立的 worktree 与分支；不要重复检查、创建或修复 worktree。',
  '- 需要并行分派时直接调用 `dispatch_tasks`；调用成功后本节点立即完成。分发节点不要先修改文件、不要启动 Chrome/浏览器、不要跑测试或基准，分发前不要自行实现共享 hooks、script 槽位等脚手架。',
  '- 共享前置改动必须由更早的普通节点完成并提交；若当前节点既要准备共享代码又要分派，应只完成其中一件事，把另一半留给后续节点或子任务。',
  '- `shell` 可以执行任意命令；命令留下的整棵子进程树会在当前节点完成、失败、取消、暂停或删除时自动全部终止。`background_start` / `background_adopt` 是唯一允许在节点结束后继续存活的进程；每个项目最多同时运行 8 个后台服务，不再需要时用 `background_stop` 停止。',
  '- 工具执行超过超时时间时不会直接失败或终止进程，而是暂停并询问用户是否继续等待；继续后会一直等到工具结束，终止才会取消工具。不要依赖超时自动杀掉命令。',
  '- `chrome` 每个项目只由 YAH 管理一个共享浏览器，`port` / `profile` 不可配置；每个节点最多同时保留 3 个标签页，节点结束时其标签页会自动关闭，没有任何活跃节点持有标签页时浏览器进程自动关闭。',
  '## 输出格式',
  '- 完成后的最终回复必须是一份结构清晰的 Markdown 报告：使用 Markdown 标题、列表、加粗以及必要的表格 / 代码块，结论先行、内容具体。',
  '- 不要输出纯文本流水账或空泛客套。',
];

const WORKER_REQUIRED_SKILLS = [
  {
    id: 'agent.worker.system',
    name: '系统提示词',
    description: '所有 Block 默认遵循的系统级执行约定',
    content: [
      '你是 YAH 中的执行 Agent。',
      '只处理当前 Block 的任务；回答简洁、基于证据；不要编造未读取到的信息。',
      '需要时使用提供的工具，不要假装工具已经执行。',
    ],
  },
  {
    id: 'agent.worker.env',
    name: '环境提示词',
    description: '项目名称、目录、工作目录与平台等环境信息，占位符由项目环境变量填充',
    content: [
      '## 环境信息',
      '- 项目：{{project_name}}',
      '- 项目目录：{{project_dirs}}',
      '- 当前工作目录（工具默认工作目录）：{{workspace}}',
      '- 平台：{{platform}}',
      '说明：所有相对路径均相对于当前工作目录解析；需要绝对路径时直接使用上述项目目录/工作目录，不要猜测。其他 {{KEY}} 占位符由项目环境变量填充。',
    ],
  },
  {
    id: 'agent.worker',
    name: 'Agent提示词',
    description: 'Worker 的职责、执行约定与输出格式',
    content: [
      '你是 YAH 的 Worker。',
      '独立完成当前 Block 的任务：先读目录结构、README 与相关文件，再动手；需要时使用提供的工具，不要编造未读取到的信息。',
      '完成后用简洁、基于证据的 Markdown 报告说明结论、改动内容、验证结果与剩余风险。',
      ...WORKER_AGENT_PROMPT_APPEND,
    ],
  },
];

const WORKER_REQUIRED_SKILL_IDS = WORKER_REQUIRED_SKILLS.map(skill => skill.id);

const AGENTS = [
  {
    id: 'worker',
    name: 'Worker',
    requiredSkills: WORKER_REQUIRED_SKILL_IDS,
    tools: WORKER_TOOLS,
  },
];

module.exports = {
  AGENTS,
  WORKER_TOOLS,
  WORKER_REQUIRED_SKILLS,
  WORKER_REQUIRED_SKILL_IDS,
  WORKER_AGENT_PROMPT_APPEND,
  SUMMARY_SKILL,
  summarySkillIdFor,
  isSummarySkillId,
};
