'use strict';

// write tool: ported from Pi's write implementation.
const fs = require('node:fs/promises');
const path = require('node:path');
const { resolveWorkspacePath } = require('./file-paths');
const { withFileMutationQueue } = require('./file-mutation-queue');

function writeTool() {
  return {
    name: 'write',
    description: 'Write content to a file. Creates the file if it doesn\'t exist, overwrites if it does. Automatically creates parent directories.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file to write (relative or absolute)' },
        content: { type: 'string', description: 'Content to write to the file' },
      },
      required: ['path', 'content'],
    },
    parallelSafe: true,
    requiresApproval: false,
    timeoutMs: 60000,
    async execute(args, ctx) {
      const rawPath = String(args?.path ?? '').trim();
      if (!rawPath) throw new Error('path is required');
      const content = String(args?.content ?? '');
      const target = resolveWorkspacePath(ctx, rawPath, { mustExist: false, kind: 'file' });
      if (target.exists) {
        // Writes through an existing symlink outside the workspace are rejected
        // by resolveWorkspacePath's realpath check; writing to a directory fails
        // from fs.writeFile as expected.
      }
      const signal = ctx?.signal;
      return withFileMutationQueue(target.absolutePath, async () => {
        const throwIfAborted = () => { if (signal?.aborted) throw new Error('Operation aborted'); };
        throwIfAborted();
        const dir = path.dirname(target.absolutePath);
        await fs.mkdir(dir, { recursive: true });
        throwIfAborted();
        await fs.writeFile(target.absolutePath, content, 'utf8');
        throwIfAborted();
        return {
          content: [{ type: 'text', text: `Successfully wrote to ${rawPath}` }],
          details: null,
        };
      });
    },
  };
}

module.exports = { writeTool };
