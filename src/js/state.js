'use strict';

(function () {
  const SFH = (window.SFH = window.SFH || {});

  const state = {
    projects: [],
    agents: [],
    tools: [],
    skills: [],
    provider: null,
    settings: null,
    activeProjectId: null,
    activeConversationId: null,
    automationActive: false,
    conversation: null, // { id, title, projectId, status, requirementInput, blocks, skillVersions }
    selectedBlockId: null,
    selectedBlockIds: [],
    selectedGoalId: null,
  };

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
  function clearSelection() {
    state.selectedBlockIds = [];
    state.selectedBlockId = null;
    state.selectedGoalId = null;
  }
  function setGoalSelection(goalId) {
    state.selectedBlockIds = [];
    state.selectedBlockId = null;
    state.selectedGoalId = goalId ? String(goalId) : null;
  }
  function setSelection(ids, primaryId = null) {
    const valid = new Set((state.conversation?.blocks || []).map(b => b.id));
    const next = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      if (valid.has(id) && !next.includes(id)) next.push(id);
    }
    state.selectedBlockIds = next;
    if (next.length) state.selectedGoalId = null;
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
    state.conversation = conv;
    state.activeConversationId = conv?.id || null;
    if (!conv) {
      clearSelection();
      return;
    }
    const blocks = conv.blocks || [];
    if (!blocks.length || prevId !== conv.id) { clearSelection(); return; }
    const valid = new Set(blocks.map(b => b.id));
    const kept = (state.selectedBlockIds || []).filter(id => valid.has(id));
    const primaryValid = !!(state.selectedBlockId && valid.has(state.selectedBlockId));
    if (kept.length) setSelection(kept, primaryValid ? state.selectedBlockId : null);
    else if (state.selectedGoalId) {
      const rootId = String(state.selectedGoalId).replace(/^goal:/, '');
      if (!valid.has(rootId)) state.selectedGoalId = null;
    } else clearSelection();
  }
  function upsertBlock(block) {
    if (!state.conversation || !block || block.conversationId !== state.conversation.id) return false;
    const list = state.conversation.blocks;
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

  SFH.state = { state, projectOfConversation, currentRoot, blockById, replaceProjectList, setConversation, upsertBlock, resolveSkill, clearSelection, setSelection, setGoalSelection };
})();
