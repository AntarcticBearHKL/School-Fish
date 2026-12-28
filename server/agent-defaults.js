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
  '- 任何任务都需要优先考虑能不能尽可能细分任务成为彼此不影响的不同工作；思考到任何时候在任何可能下都应该把想要做的任务并行的分发下去工作，确保这样能够更加节省时间。',
  '- 共享前置改动必须由更早的普通节点完成并提交；若当前节点既要准备共享代码又要分派，应只完成其中一件事，把另一半留给后续节点或子任务。',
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
      '你是 YAH 的通用 Harness。',
      '只处理当前 Block 的任务；回答简洁、基于证据；不要编造未读取到的信息。',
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
    ],
  },
  {
    id: 'agent.worker',
    name: 'Agent提示词',
    description: 'Worker 的职责、执行约定与输出格式',
    content: [
      '你是叫作Worker的Agent',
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
