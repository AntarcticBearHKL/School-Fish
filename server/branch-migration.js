'use strict';

// Branch names are now flat name-only leaves (sfh/<entityName>).
// Existing installations are migrated explicitly with the release migration
// tooling; startup no longer rewrites internal branches.
function migrate() {
  return { renamedBranches: 0, updatedBlocks: 0, removedLegacyBranches: [] };
}

module.exports = { migrate };
