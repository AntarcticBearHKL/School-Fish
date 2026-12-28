'use strict';

// Shared markup for the inline Enter / Leave Merge rows inside task cards.
// Each node shows two stacked, concise lines:
//   进入：<target branch>
//   完成：<target branch>
// No sync/merge status wording here — detailed state lives in the Merge block
// detail window. Branches are always shown in full `prefix/id` form.
(function () {
  const YAH = (window.YAH = window.YAH || {});
  const OPEN_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5h11v11"/><path d="M19 5 7 17"/></svg>';
  const FOLDER_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/></svg>';

  function roleOf(block) {
    return block?.inputMeta?.mergeRole === 'leave' ? 'leave' : 'enter';
  }

  function targetBranchOf(block) {
    const meta = block?.inputMeta || {};
    if (String(meta.targetBranch || '').trim()) return String(meta.targetBranch).trim();
    if (String(meta.mergeTargetBranch || '').trim()) return String(meta.mergeTargetBranch).trim();
    const log = (Array.isArray(meta.log) ? meta.log : []).map(item => String(item?.text || '')).join('\n');
    const matched = log.match(/(?:目标分支|主分支)\s+([^\s，。]+)/);
    if (matched?.[1]) return matched[1];
    return 'main';
  }

  function stateInfo(block) {
    return { text: targetBranchOf(block), tone: 'st-idle' };
  }

  function lipHtml(block) {
    const role = roleOf(block);
    const target = targetBranchOf(block);
    const label = role === 'enter' ? '进入' : '完成';
    const tip = `${label} · ${target}`;
    return `<div class="merge-lip ${role} static" title="${YAH.dom.esc(tip)}"><span class="lip-label">${label}：</span><span class="lip-branch">${YAH.dom.esc(target)}</span></div>`;
  }

  function toolbarHtml(block) {
    const id = YAH.dom.esc(block?.id || '');
    return `<div class="node-toolbar merge-toolbar">
      <button class="node-toolbar-btn node-toolbar-open" type="button" data-open-block="${id}" title="打开 Merge 块详情" aria-label="打开 Merge 块详情">${OPEN_ICON}<span>详情</span></button>
      <button class="node-toolbar-btn node-toolbar-folder" type="button" data-open-worktree="${id}" title="打开 worktree 文件夹" aria-label="打开 worktree 文件夹">${FOLDER_ICON}<span>文件夹</span></button>
    </div>`;
  }

  YAH.mergeBlocksUi = { roleOf, stateInfo, targetBranchOf, lipHtml, toolbarHtml };
})();
