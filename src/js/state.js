'use strict';

(function () {
  const YAH = (window.YAH = window.YAH || {});

  const state = {
    projects: [],
    agents: [],
    tools: [],
    skills: [],
    provider: null,
    settings: null,
    activeProjectId: null,
    activeConversationId: null,
    conversation: null, // { id, title, projectId, status, requirementInput, blocks, mergeBlocks, skillVersions }
    selectedBlockId: null,
    selectedBlockIds: [],
  };

  function mergeBlocksOf(conv = state.conversation) {
    if (!conv) return [];
    if (!Array.isArray(conv.mergeBlocks)) conv.mergeBlocks = [];
    return conv.mergeBlocks;
  }
  function allBlocksOf(conv = state.conversation) {
    if (!conv) return [];
    return [...(conv.blocks || []), ...mergeBlocksOf(conv)];
  }

  function projectOfConversation(conversationId) {
    for (const project of state.projects) {
      if (project.roots?.some(root => root.id === conversationId)) return project;
    }
    return null;
  }
  function currentRoot() {
    if (!state.conversation) return null;
    return state.conversation.blocks.find(b => !b.parentBlockId) || null;
  }
  function blockById(id) {
    return state.conversation?.blocks.find(b => b.id === id) || null;
  }
  function mergeBlockById(id) {
    return mergeBlocksOf().find(b => b.id === id) || null;
  }
  function anyBlockById(id) {
    return blockById(id) || mergeBlockById(id);
  }
  function mergeBlocksForOwner(ownerId) {
    const list = mergeBlocksOf().filter(block => String(block.inputMeta?.ownerBlockId || '') === String(ownerId || ''));
    return {
      enter: list.find(block => block.inputMeta?.mergeRole === 'enter') || null,
      leave: list.find(block => block.inputMeta?.mergeRole === 'leave') || null,
    };
  }
  function clearSelection() {
    state.selectedBlockIds = [];
    state.selectedBlockId = null;
  }
  function setSelection(ids, primaryId = null) {
    const valid = new Set(allBlocksOf().map(b => b.id));
    const next = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      if (valid.has(id) && !next.includes(id)) next.push(id);
    }
    state.selectedBlockIds = next;
    if (primaryId && next.includes(primaryId)) state.selectedBlockId = primaryId;
    else if (state.selectedBlockId && next.includes(state.selectedBlockId)) { /* keep primary */ }
    else state.selectedBlockId = next[next.length - 1] || null;
    return next.slice();
  }
  function replaceProjectList(projects) {
    state.projects = Array.isArray(projects) ? projects : [];
    if (state.activeConversationId) {
      const matchedRoot = state.projects.flatMap(p => p.roots || []).find(r => r.id === state.activeConversationId);
      if (!matchedRoot) {
        state.activeConversationId = null; state.conversation = null; clearSelection();
      } else if (state.conversation) {
        state.conversation.title = matchedRoot.title;
      }
    }
  }
  function setConversation(conv) {
    const prevId = state.conversation?.id || null;
    if (conv) mergeBlocksOf(conv);
    state.conversation = conv;
    state.activeConversationId = conv?.id || null;
    if (!conv) {
      clearSelection();
      return;
    }
    const blocks = conv.blocks || [];
    if (!allBlocksOf().length || prevId !== conv.id) { clearSelection(); return; }
    const valid = new Set(allBlocksOf().map(b => b.id));
    const kept = (state.selectedBlockIds || []).filter(id => valid.has(id));
    const primaryValid = !!(state.selectedBlockId && valid.has(state.selectedBlockId));
    if (kept.length) setSelection(kept, primaryValid ? state.selectedBlockId : null);
    else clearSelection();
  }
  function upsertBlock(block) {
    if (!state.conversation || !block || block.conversationId !== state.conversation.id) return false;
    const isMerge = block.kind === 'merge';
    const list = isMerge ? mergeBlocksOf() : state.conversation.blocks;
    const idx = list.findIndex(b => b.id === block.id);
    if (idx >= 0) list[idx] = block;
    else list.push(block);
    list.sort((a, b) => (a.seq || 0) - (b.seq || 0));
    return true;
  }
  function resolveSkill(ref, conv = state.conversation) {
    const key = `${ref.id}@${ref.version}`;
    const fromConv = conv?.skillVersions?.[key];
    if (fromConv) return fromConv;
    const skill = (state.skills || []).find(s => s.id === ref.id);
    if (skill && Number(skill.version) === Number(ref.version)) return skill;
    return { id: ref.id, version: ref.version, name: skill?.name || ref.id, content: [] };
  }

  YAH.state = { state, projectOfConversation, currentRoot, blockById, mergeBlockById, anyBlockById, mergeBlocksForOwner, mergeBlocksOf, replaceProjectList, setConversation, upsertBlock, resolveSkill, clearSelection, setSelection };
})();
