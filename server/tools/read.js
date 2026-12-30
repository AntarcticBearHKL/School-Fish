'use strict';

// read tool: workspace-confined file reader with offset/limit and Pi-style
// 2000-line / 50KB head truncation notices.
const fs = require('node:fs/promises');
const { resolveWorkspacePath } = require('./file-paths');
const { isHarbor, bridgeCall } = require('./harbor-bridge');

const DEFAULT_MAX_LINES = 2000;
const DEFAULT_MAX_BYTES = 50 * 1024;

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function truncateHead(content, maxLines = DEFAULT_MAX_LINES, maxBytes = DEFAULT_MAX_BYTES) {
  const totalBytes = Buffer.byteLength(content, 'utf8');
  const lines = String(content).split('\n');
  if (lines.length && content.endsWith('\n')) lines.pop();
  const totalLines = lines.length;
  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return { content, truncated: false, truncatedBy: null, totalLines, outputLines: totalLines, firstLineExceedsLimit: false };
  }
  const firstLineBytes = Buffer.byteLength(lines[0] || '', 'utf8');
  if (firstLineBytes > maxBytes) {
    return { content: '', truncated: true, truncatedBy: 'bytes', totalLines, outputLines: 0, firstLineExceedsLimit: true };
  }
  const out = [];
  let bytes = 0;
  let truncatedBy = 'lines';
  for (let i = 0; i < lines.length && i < maxLines; i += 1) {
    const line = lines[i];
    const lineBytes = Buffer.byteLength(line, 'utf8') + (i > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) { truncatedBy = 'bytes'; break; }
    out.push(line);
    bytes += lineBytes;
  }
  if (out.length >= maxLines && bytes <= maxBytes) truncatedBy = 'lines';
  return { content: out.join('\n'), truncated: true, truncatedBy, totalLines, outputLines: out.length, firstLineExceedsLimit: false };
}

function formatReadBuffer(buffer, rawPath, args) {
  if (buffer.includes(0)) throw new Error(`read: ${rawPath} looks like a binary file; use shell/Python to inspect it`);
  const text = buffer.toString('utf8');
  const offset = args?.offset === undefined || args?.offset === null ? undefined : Number(args.offset);
  const limit = args?.limit === undefined || args?.limit === null ? undefined : Number(args.limit);
  const allLines = text.split('\n');
  const totalFileLines = allLines.length;
  const startLine = offset ? Math.max(0, offset - 1) : 0;
  if (offset !== undefined && startLine >= totalFileLines) {
    throw new Error(`Offset ${offset} is beyond end of file (${totalFileLines} lines total)`);
  }
  const endLine = limit === undefined ? undefined : Math.min(startLine + Math.max(0, limit), totalFileLines);
  const selected = allLines.slice(startLine, endLine);
  const selectedText = selected.join('\n');
  const trunc = truncateHead(selectedText);
  const startDisplay = startLine + 1;
  if (trunc.firstLineExceedsLimit) {
    const size = formatSize(Buffer.byteLength(allLines[startLine] || '', 'utf8'));
    return `[Line ${startDisplay} is ${size}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use shell: sed -n '${startDisplay}p' ${rawPath} | head -c ${DEFAULT_MAX_BYTES}]`;
  }
  if (trunc.truncated) {
    const endDisplay = startDisplay + trunc.outputLines - 1;
    const next = endDisplay + 1;
    if (trunc.truncatedBy === 'lines') {
      return `${trunc.content}\n\n[Showing lines ${startDisplay}-${endDisplay} of ${totalFileLines}. Use offset=${next} to continue.]`;
    }
    return `${trunc.content}\n\n[Showing lines ${startDisplay}-${endDisplay} of ${totalFileLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Use offset=${next} to continue.]`;
  }
  if (limit !== undefined && endLine !== undefined && endLine < totalFileLines) {
    const remaining = totalFileLines - endLine;
    return `${selectedText}\n\n[${remaining} more lines in file. Use offset=${endLine + 1} to continue.]`;
  }
  return selectedText;
}

function readTool() {
  return {
    name: 'read',
    description: `Read the contents of a file. Supports text files. For text files, output is truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file to read (relative or absolute)' },
        offset: { type: 'number', description: 'Line number to start reading from (1-indexed)' },
        limit: { type: 'number', description: 'Maximum number of lines to read' },
      },
      required: ['path'],
    },
    parallelSafe: true,
    requiresApproval: false,
    timeoutMs: 30000,
    async execute(args, ctx) {
      const rawPath = String(args?.path ?? '').trim();
      if (!rawPath) throw new Error('path is required');
      const signal = ctx?.signal;
      if (signal?.aborted) throw new Error('Operation aborted');
      if (isHarbor(ctx)) {
        const result = await bridgeCall(ctx, 'read_file', { path: rawPath });
        if (signal?.aborted) throw new Error('Operation aborted');
        if (result?.error) throw new Error(result.error);
        const buffer = Buffer.from(String(result?.base64 || ''), 'base64');
        return formatReadBuffer(buffer, rawPath, args);
      }
      const target = resolveWorkspacePath(ctx, rawPath, { mustExist: true, kind: 'file' });
      let buffer;
      try {
        buffer = await fs.readFile(target.absolutePath);
      } catch (error) {
        if (error?.code === 'EISDIR') throw new Error(`EISDIR: ${rawPath} is a directory`);
        throw error;
      }
      if (signal?.aborted) throw new Error('Operation aborted');
      return formatReadBuffer(buffer, rawPath, args);
    },
  };
}

module.exports = { readTool };
