'use strict';

// edit tool: ported from Pi's exact-text replacement implementation.
const fs = require('node:fs/promises');
const { resolveWorkspacePath } = require('./file-paths');
const { withFileMutationQueue } = require('./file-mutation-queue');
const { isHarbor, bridgeCall } = require('./harbor-bridge');
const {
  normalizeToLF,
  splitBom,
  applyEditsToNormalizedContent,
  applyReplacementsToOriginal,
  generateEditDiff,
} = require('./edit-diff');

function isSingleEditInput(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && typeof value.oldText === 'string' && typeof value.newText === 'string';
}

function prepareEditInput(input) {
  if (!input || typeof input !== 'object') return input;
  const args = { ...input };
  if (typeof args.edits === 'string') {
    try {
      const parsed = JSON.parse(args.edits);
      if (Array.isArray(parsed)) args.edits = parsed;
      else if (isSingleEditInput(parsed)) args.edits = [parsed];
    } catch (_) { /* validation reports it later */ }
  } else if (isSingleEditInput(args.edits)) {
    args.edits = [args.edits];
  }
  if (typeof args.oldText === 'string' && typeof args.newText === 'string') {
    const edits = Array.isArray(args.edits) ? [...args.edits] : [];
    edits.push({ oldText: args.oldText, newText: args.newText });
    delete args.oldText;
    delete args.newText;
    args.edits = edits;
  }
  return args;
}

function validateEditInput(input) {
  if (!Array.isArray(input?.edits) || input.edits.length === 0) {
    throw new Error('Edit tool input is invalid. edits must contain at least one replacement.');
  }
  const edits = input.edits.map((edit, index) => {
    if (!edit || typeof edit !== 'object' || typeof edit.oldText !== 'string' || typeof edit.newText !== 'string') {
      throw new Error(`edits[${index}] must contain string oldText and newText.`);
    }
    return { oldText: edit.oldText, newText: edit.newText };
  });
  return { path: String(input.path ?? '').trim(), edits };
}

function editTool() {
  return {
    name: 'edit',
    description: 'Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file to edit (relative or absolute)' },
        edits: {
          type: 'array',
          description: 'One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.',
          items: {
            type: 'object',
            properties: {
              oldText: { type: 'string', description: 'Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.' },
              newText: { type: 'string', description: 'Replacement text for this targeted edit.' },
            },
            required: ['oldText', 'newText'],
          },
        },
      },
      required: ['path', 'edits'],
    },
    parallelSafe: true,
    requiresApproval: false,
    timeoutMs: 60000,
    async execute(rawArgs, ctx) {
      const { path: rawPath, edits } = validateEditInput(prepareEditInput(rawArgs));
      if (!rawPath) throw new Error('path is required');
      const signal = ctx?.signal;
      if (signal?.aborted) throw new Error('Operation aborted');
      if (isHarbor(ctx)) {
        let rawContent;
        try {
          const res = await bridgeCall(ctx, 'read_file', { path: rawPath });
          if (res?.error) throw new Error(res.error);
          rawContent = Buffer.from(String(res?.base64 || ''), 'base64').toString('utf8');
        } catch (error) {
          throw new Error(`Could not edit file: ${rawPath}. ${error?.message || error}`);
        }
        if (signal?.aborted) throw new Error('Operation aborted');
        const { bom, text: content } = splitBom(rawContent);
        const normalizedContent = normalizeToLF(content);
        const { baseContent, newContent, replacements } = applyEditsToNormalizedContent(
          normalizedContent,
          edits,
          rawPath
        );
        const editDiff = generateEditDiff(rawPath, baseContent, newContent, replacements);
        if (signal?.aborted) throw new Error('Operation aborted');
        const finalContent = bom + (content === normalizedContent
          ? newContent
          : applyReplacementsToOriginal(content, replacements, normalizedContent));
        await bridgeCall(ctx, 'write_file', { path: rawPath, content: finalContent });
        if (signal?.aborted) throw new Error('Operation aborted');
        return {
          content: [{ type: 'text', text: `Successfully replaced ${edits.length} block(s) in ${rawPath}.` }],
          details: editDiff,
        };
      }
      const target = resolveWorkspacePath(ctx, rawPath, { mustExist: true, kind: 'file' });
      return withFileMutationQueue(target.absolutePath, async () => {
        const throwIfAborted = () => { if (signal?.aborted) throw new Error('Operation aborted'); };
        throwIfAborted();
        let buffer;
        try {
          buffer = await fs.readFile(target.absolutePath);
        } catch (error) {
          throw new Error(`Could not edit file: ${rawPath}. ${error?.message || error}`);
        }
        throwIfAborted();
        const rawContent = buffer.toString('utf8');
        const { bom, text: content } = splitBom(rawContent);
        const normalizedContent = normalizeToLF(content);
        const { baseContent, newContent, replacements } = applyEditsToNormalizedContent(
          normalizedContent,
          edits,
          target.spelling
        );
        // Compute diff before writing so a diff failure cannot happen after write.
        const editDiff = generateEditDiff(target.spelling, baseContent, newContent, replacements);
        throwIfAborted();
        const finalContent = bom + (content === normalizedContent
          ? newContent
          : applyReplacementsToOriginal(content, replacements, normalizedContent));
        await fs.writeFile(target.absolutePath, finalContent, 'utf8');
        throwIfAborted();
        return {
          content: [{ type: 'text', text: `Successfully replaced ${edits.length} block(s) in ${target.spelling}.` }],
          details: editDiff,
        };
      });
    },
  };
}

module.exports = { editTool };
