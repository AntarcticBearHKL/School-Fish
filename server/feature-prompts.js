'use strict';

// Editable feature prompts. System-driven agent work (workspace init, goal
// heartbeat/claim, chain integration, workspace publish and merge feedback)
// is delivered as a normal prompt to an Agent instead of hidden fixed logic.
// Every template supports {{variable}} placeholders rendered from the live
// workspace/chain/branch context before the Block is created.

const FEATURE_PROMPTS = [
  {
    key: 'workspace_init',
    title: 'Initialize Workspace',
    description: 'Sent to a workspace Main Chain to prepare the independent clone environment and baseline build.',
    variables: [
      { name: 'projectName', description: 'Project name' },
      { name: 'projectWorkspace', description: 'Main project checkout path' },
      { name: 'projectMainBranch', description: 'Main project branch' },
      { name: 'workspaceId', description: 'Conversation / workspace id' },
      { name: 'workspaceTitle', description: 'Workspace title' },
      { name: 'workspacePath', description: 'Independent workspace clone path' },
      { name: 'workspaceBranch', description: 'Workspace branch' },
      { name: 'workspaceOrigin', description: 'Git origin URL configured for the workspace clone' },
    ],
    defaultText: [
      'You are the Main Chain of workspace "{{workspaceTitle}}" ({{workspaceId}}) for project "{{projectName}}".',
      'Your job is to initialize the independent workspace clone so it can build and test on its own.',
      '',
      'Workspace path: {{workspacePath}}',
      'Workspace branch: {{workspaceBranch}}',
      'Workspace origin: {{workspaceOrigin}}',
      'Project main checkout: {{projectWorkspace}} (branch {{projectMainBranch}})',
      '',
      'Steps:',
      '1. Inspect README, build files, wrapper scripts and workspace configuration to learn the required toolchain versions.',
      '2. Detect the machine toolchain from environment variables (for example JAVA_HOME, ANDROID_HOME, ANDROID_SDK_ROOT, PATH), common install locations, and installed SDK/package-manager directories. Do not assume another machine or the main project checkout is visible.',
      '3. Configure the workspace so it can build independently: SDK path files (for example local.properties), package dependencies, environment files and local caches. Install missing dependencies when a package manager/wrapper is available; if a required toolchain cannot be found, report exactly what is missing.',
      '4. Machine-specific environment setup must stay untracked/ignored or machine-global (for example local.properties, environment variables, ~/.gradle/gradle.properties). Never edit tracked build, dependency or package-management files such as gradle.properties, build.gradle, settings.gradle, package.json, lockfiles or pom.xml for environment setup, and never commit environment-only changes; those files belong to the shared product repository.',
      '5. Keep all environment configuration local to this workspace clone or machine-global. Do not edit files in the main project checkout and do not copy secrets from other machines.',
      '6. Run a baseline build or verification command in the workspace and fix only environment/setup problems.',
      '7. Do not commit, push or merge anything; environment setup changes must not enter the workspace branch or the project repository.',
      '8. Finish with a concise report: detected toolchain and paths, files created or changed, exact build/test command, and whether baseline verification passed.',
    ].join('\n'),
  },
  {
    key: 'goal_heartbeat',
    title: 'Goal Heartbeat / Claim Work',
    description: 'Sent to an idle work chain when it should inspect the shared goal board, claim a goal, or continue its work.',
    variables: [
      { name: 'projectName', description: 'Project name' },
      { name: 'workspaceTitle', description: 'Workspace title' },
      { name: 'chainId', description: 'Current chain id' },
      { name: 'chainBranch', description: 'Current chain branch' },
      { name: 'reminder', description: 'Whether this is a reminder for an unfinished claimed goal' },
      { name: 'openGoalCount', description: 'Number of open goals visible on the board' },
      { name: 'openGoals', description: 'Formatted open goal list' },
      { name: 'myDoing', description: 'Formatted goals already claimed by this chain' },
    ],
    defaultText: [
      '[Goal Board Heartbeat] Project: {{projectName}} · Workspace: {{workspaceTitle}} · Chain: {{chainId}} ({{chainBranch}})',
      'Reminder mode: {{reminder}}',
      'Goals already claimed by this chain (unfinished):',
      '{{myDoing}}',
      'Open goals on the shared board ({{openGoalCount}}):',
      '{{openGoals}}',
      '',
      'First call goal_board (action="list") to inspect the shared goal board: rawRequirements are the original requirements and goals are all goals, including status, claiming chain, testBundle/testBundleWorkspaceId, description and acceptance information.',
      'Decide for yourself what to do. If this is reminder mode, continue your claimed goal first; if you cannot continue, release it with release_goal so another chain can take over. If you see a suitable open goal that belongs to your workspace (no unfinished dependencies and test bundle not locked to another workspace), claim it with claim_goal and own it: use dispatch_tasks for implementation work and complete it with complete_goal when done. If you claim an "Analyze Requirement" goal, read the original requirement, split it into the smallest independently testable functional goals, mark which goals must be tested together with the exact same testBundle value in goal_board action add_goals, and if the requirement needs UI or frontend design, add a design goal first with design: true and make the UI implementation goals depend on it; then complete the analysis goal with complete_goal; this does not need dispatch_tasks. If you claim a design goal, create the HTML design with design_create (or design_update) and leave the goal in progress for user review; do not call complete_goal. If no goal fits or you do not want to work, end the round without claiming. Do not touch goals another chain is handling.',
    ].join('\n'),
  },
  {
    key: 'design_revision',
    title: 'Design Revision Request',
    description: 'Sent to the owning chain when the user requests changes to a design from the canvas review panel.',
    variables: [
      { name: 'designTitle', description: 'Design title' },
      { name: 'designId', description: 'Design id' },
      { name: 'goalId', description: 'Linked design goal id' },
      { name: 'version', description: 'Current latest design version' },
      { name: 'nodeIds', description: 'Comma-separated participating design node IDs' },
      { name: 'changeRequest', description: 'User change request comment' },
    ],
    defaultText: [
      '[Design Revision Requested]',
      'Design: "{{designTitle}}" (designId: {{designId}}, goalId: {{goalId}}, current version: v{{version}})',
      'Participating design node IDs: {{nodeIds}}',
      'User change request:',
      '{{changeRequest}}',
      '',
      'Instructions:',
      '1. Call design_get with designId "{{designId}}" first. Read the current HTML, spec, all review comments and participating design node IDs; use work_get on those nodes if you need the original design details.',
      '2. Call design_update with designId "{{designId}}", baseVersion: {{version}}, and the complete revised self-contained HTML (inline CSS/JS so it previews naturally on the canvas).',
      '3. This is design work only: do not edit product code and do not commit files. Do not call complete_goal for the design goal; the design goal stays in progress until the user approves the new version in the canvas UI.',
    ].join('\n'),
  },
  {
    key: 'chain_merge',
    title: 'Merge Chain into Workspace',
    description: 'Sent to the workspace Main Chain after the system detects unmerged commits on a finished work-chain branch; merges the branch into the workspace branch and runs workspace tests.',
    variables: [
      { name: 'projectName', description: 'Project name' },
      { name: 'projectWorkspace', description: 'Main project checkout path' },
      { name: 'projectMainBranch', description: 'Main project branch' },
      { name: 'workspaceId', description: 'Conversation / workspace id' },
      { name: 'workspaceTitle', description: 'Workspace title' },
      { name: 'workspacePath', description: 'Independent workspace clone path' },
      { name: 'workspaceBranch', description: 'Workspace integration branch' },
      { name: 'workspaceOrigin', description: 'Git origin URL of the workspace clone' },
      { name: 'chainId', description: 'Work chain id to merge' },
      { name: 'chainTitle', description: 'Work chain title / goal' },
      { name: 'chainBranch', description: 'Work chain branch to merge into the workspace branch' },
    ],
    defaultText: [
      'You are the Main Chain of workspace "{{workspaceTitle}}" ({{workspaceId}}) for project "{{projectName}}".',
      'A goal work branch has finished and must be merged into its requirement/test-bundle branch. You must not take on goal-board work.',
      '',
      'Workspace path: {{workspacePath}}',
      'Target requirement/test-bundle branch: {{workspaceBranch}}',
      'Workspace origin: {{workspaceOrigin}}',
      'Chain to merge: {{chainId}} — {{chainTitle}}',
      'Goal source branch: {{chainBranch}}',
      '',
      'Steps:',
      '1. Work in {{workspacePath}}. Switch to the target branch {{workspaceBranch}} and confirm the working tree is clean.',
      '2. {{workspaceBranch}} is a requirement/test-bundle branch local to this workspace clone; do not pull or push it from origin.',
      '3. Merge {{chainBranch}} into {{workspaceBranch}}. The system only dispatches this task after confirming the goal branch has real changes not yet contained in the target branch.',
      '4. Resolve conflicts in the workspace clone if needed, then commit the merge.',
      '5. Run the workspace build/tests using the environment documented by workspace initialization when available. Do not push to the remote.',
      '6. Do not modify the main project checkout ({{projectWorkspace}}).',
      '7. Finish with a concise report: target branch, merged commit, conflicts resolved, test command, and pass/fail status.',
    ].join('\n'),
  },
  {
    key: 'workspace_publish',
    title: 'Publish Workspace to Main Project',
    description: 'Sent to the workspace Main Chain to pull the latest target branch and merge the finished workspace branch into the main project.',
    variables: [
      { name: 'projectName', description: 'Project name' },
      { name: 'projectWorkspace', description: 'Main project checkout path' },
      { name: 'projectMainBranch', description: 'Default main branch' },
      { name: 'workspaceId', description: 'Conversation / workspace id' },
      { name: 'workspaceTitle', description: 'Workspace title' },
      { name: 'workspacePath', description: 'Independent workspace clone path' },
      { name: 'workspaceBranch', description: 'Workspace branch to publish' },
      { name: 'workspaceOrigin', description: 'Git origin URL of the workspace clone' },
      { name: 'targetBranch', description: 'Target project branch selected for publish' },
    ],
    defaultText: [
      'You are the Main Chain of workspace "{{workspaceTitle}}" ({{workspaceId}}) for project "{{projectName}}".',
      'The workspace is ready to be published into project branch "{{targetBranch}}".',
      '',
      'Workspace path: {{workspacePath}}',
      'Workspace branch (source): {{workspaceBranch}}',
      'Workspace origin: {{workspaceOrigin}}',
      'Main project checkout: {{projectWorkspace}}',
      'Main project default branch: {{projectMainBranch}}',
      'Publish target branch: {{targetBranch}}',
      '',
      'Steps:',
      '1. In the workspace clone {{workspacePath}}, confirm {{workspaceBranch}} is ready and up to date with the latest work.',
      '2. In the main project checkout {{projectWorkspace}}, switch to target branch "{{targetBranch}}" and pull the latest changes from origin first (for example git pull --ff-only). If the checkout is dirty, stop and report the dirty files instead of discarding them.',
      '3. In {{projectWorkspace}}, fetch the workspace branch from the workspace clone (for example git fetch "{{workspacePath}}" "{{workspaceBranch}}") and merge FETCH_HEAD into "{{targetBranch}}" without force-pushing.',
      '4. Resolve conflicts in {{projectWorkspace}} if needed, commit the merge, and run the project/workspace verification or build checks.',
      '5. Never force-push, never rewrite shared history, and do not modify unrelated branches.',
      '6. Finish with a concise report: target branch, resulting commit, tests run, and pass/fail status. If the target branch cannot be merged safely, stop and report the reason.',
    ].join('\n'),
  },
  {
    key: 'requirement_merge',
    title: 'Merge Requirement into Main',
    description: 'Sent to the Main Chain of one assigned workspace to merge that workspace\'s requirement/test-bundle branches into the project main branch. Contributions are claimed one at a time under a lock; the requirement is complete only after every assigned workspace contribution is done.',
    variables: [
      { name: 'projectName', description: 'Project name' },
      { name: 'projectWorkspace', description: 'Main project checkout path' },
      { name: 'projectMainBranch', description: 'Default project main branch' },
      { name: 'targetBranch', description: 'Target project branch (usually main)' },
      { name: 'requirementId', description: 'Requirement id being merged into main' },
      { name: 'requirementTitle', description: 'Requirement text/title' },
      { name: 'workspaceId', description: 'Workspace id contributing this merge' },
      { name: 'workspaceTitle', description: 'Workspace title' },
      { name: 'workspacePath', description: 'Workspace clone containing the requirement branches' },
      { name: 'workspaceOrigin', description: 'Git origin of the workspace clone' },
      { name: 'sourceBranches', description: 'Requirement/test-bundle branches to merge from this workspace' },
    ],
    defaultText: [
      'You are the Main Chain of workspace "{{workspaceTitle}}" ({{workspaceId}}) for project "{{projectName}}".',
      'Merge the requirement work contributed by this workspace into project branch "{{targetBranch}}". You must not take on goal-board work.',
      '',
      'Requirement: {{requirementId}} — {{requirementTitle}}',
      'Workspace path (source repo): {{workspacePath}}',
      'Workspace origin: {{workspaceOrigin}}',
      'Main project checkout: {{projectWorkspace}}',
      'Target branch: {{targetBranch}}',
      'Requirement/test-bundle branches from this workspace to merge:',
      '{{sourceBranches}}',
      '',
      'Steps:',
      '1. In the main project checkout {{projectWorkspace}}, switch to "{{targetBranch}}" and pull the latest changes from origin first (for example git fetch origin and git pull --ff-only). If the checkout is dirty, stop and report the dirty files instead of discarding them.',
      '2. For every branch listed above, fetch it from the workspace clone {{workspacePath}} (for example git fetch "{{workspacePath}}" "<branch>"), merge it into "{{targetBranch}}" one at a time, resolve conflicts, and commit.',
      '3. After all listed branches are merged, run the project/workspace build and verification checks that are available.',
      '4. Never force-push, never rewrite shared history, and do not modify unrelated branches.',
      '5. Finish with a concise report: target branch, merged branch commits, conflicts resolved, tests run, and pass/fail status. If a branch cannot be merged safely, stop and report the reason.',
    ].join('\n'),
  },
  {
    key: 'parallel_merge_feedback',
    title: 'Parallel Merge Feedback',
    description: 'Sent to a Fusion Orchestrator when parallel worker branches are not yet merged into its chain branch.',
    variables: [
      { name: 'missingBranches', description: 'Branches still missing from the current HEAD' },
      { name: 'chainBranch', description: 'Current chain branch' },
    ],
    defaultText: [
      '[Parallel Sub-branches Not Yet Fully Merged]',
      'The following parallel sub-branches have not been merged into the current branch ({{chainBranch}}): {{missingBranches}}.',
      'Immediately run `git merge <sub-branch>` via `shell` to merge them; if conflicts occur, resolve them with `read` / `edit` / `write`, then `git add` / `git commit`.',
      'After confirming all sub-branches have been merged into the current branch, provide the final report or continue dispatching the next round of tasks.',
    ].join('\n'),
  },
  {
    key: 'verification_feedback',
    title: 'Verification Failure Feedback',
    description: 'Sent to a chain node when its verification command fails and needs a repair round.',
    variables: [
      { name: 'command', description: 'Verification command' },
      { name: 'exitCode', description: 'Exit code' },
      { name: 'output', description: 'Output tail' },
      { name: 'round', description: 'Repair round number' },
    ],
    defaultText: [
      '[Pre-merge Verification Failed]',
      'The system ran verification command `{{command}}` in the current worktree and it failed (exit code {{exitCode}}, repair attempt {{round}}).',
      'Output (tail):',
      '```',
      '{{output}}',
      '```',
      'Fix these issues directly in the current worktree and complete the task; do not redo unrelated work. The system will automatically verify again once you finish.',
    ].join('\n'),
  },
];

const BY_KEY = new Map(FEATURE_PROMPTS.map(item => [item.key, item]));

function defaultFeaturePrompts() {
  const out = {};
  for (const item of FEATURE_PROMPTS) out[item.key] = item.defaultText;
  return out;
}

function normalizeFeaturePrompts(input) {
  const source = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const item of FEATURE_PROMPTS) {
    const value = source[item.key];
    out[item.key] = typeof value === 'string' && value.trim() ? value : item.defaultText;
  }
  return out;
}

function getFeaturePrompts(settings = null) {
  const owner = settings && typeof settings === 'object' ? settings : require('./store').loadSettings();
  return normalizeFeaturePrompts(owner.featurePrompts || {});
}

function getFeatureTemplate(key, settings = null) {
  const def = BY_KEY.get(key);
  if (!def) throw new Error(`unknown feature prompt: ${key}`);
  return getFeaturePrompts(settings)[key] || def.defaultText;
}

function renderFeaturePrompt(key, vars = {}, settings = null) {
  const template = getFeatureTemplate(key, settings);
  const values = vars && typeof vars === 'object' ? vars : {};
  return String(template).replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (all, name) => (
    Object.prototype.hasOwnProperty.call(values, name) && values[name] !== undefined && values[name] !== null
      ? String(values[name])
      : all
  ));
}

function featurePromptCatalog() {
  return FEATURE_PROMPTS.map(item => ({
    key: item.key,
    title: item.title,
    description: item.description,
    variables: item.variables.map(variable => ({ ...variable })),
    defaultText: item.defaultText,
  }));
}

module.exports = {
  FEATURE_PROMPTS,
  defaultFeaturePrompts,
  normalizeFeaturePrompts,
  getFeaturePrompts,
  getFeatureTemplate,
  renderFeaturePrompt,
  featurePromptCatalog,
};
