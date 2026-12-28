'use strict';

// Port of Pi's edit-diff utilities: exact/fuzzy text replacement, BOM and line
// ending preservation, overlap/duplicate validation, and compact edit diffs.

function normalizeToLF(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function splitBom(text) {
  const raw = String(text ?? '');
  return raw.charCodeAt(0) === 0xFEFF ? { bom: '\uFEFF', text: raw.slice(1) } : { bom: '', text: raw };
}

function normalizeForFuzzyMatch(text) {
  return normalizeToLF(text)
    .normalize('NFKC')
    .split('\n')
    .map(line => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ');
}

function splitLinesWithEndings(content) {
  return String(content || '').match(/[^\n]*\n|[^\n]+/g) || [];
}

function getLineSpans(content) {
  let offset = 0;
  return splitLinesWithEndings(content).map(line => {
    const span = { start: offset, end: offset + line.length };
    offset = span.end;
    return span;
  });
}

function getLineEndingAt(content, offset) {
  let lineFeed = content.indexOf('\n', offset);
  if (lineFeed === -1) lineFeed = content.lastIndexOf('\n', offset);
  if (lineFeed === -1) return content.includes('\r') ? '\r' : '\n';
  return content[lineFeed - 1] === '\r' ? '\r\n' : '\n';
}

function applyReplacementsToOriginal(originalContent, replacements, baseContent) {
  if (originalContent === baseContent) {
    return applyReplacements(originalContent, replacements);
  }
  let crlfBefore = 0;
  let nextCrlf = originalContent.indexOf('\r\n');
  const toOriginal = (offset) => {
    while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset) {
      crlfBefore += 1;
      nextCrlf = originalContent.indexOf('\r\n', nextCrlf + 2);
    }
    return offset + crlfBefore;
  };
  const parts = [];
  let endsWithCr = false;
  const push = (part) => {
    if (!part.length) return;
    if (endsWithCr && part[0] === '\n') parts.push('\n');
    parts.push(part);
    endsWithCr = part[part.length - 1] === '\r';
  };
  let position = 0;
  for (const replacement of replacements) {
    const start = toOriginal(replacement.matchIndex);
    push(originalContent.slice(position, start));
    const ending = getLineEndingAt(originalContent, start);
    push(ending === '\n' ? replacement.newText : replacement.newText.replaceAll('\n', ending));
    position = toOriginal(replacement.matchIndex + replacement.matchLength);
  }
  push(originalContent.slice(position));
  return parts.join('');
}

function getReplacementLineRange(lines, replacement) {
  const replacementStart = replacement.matchIndex;
  const replacementEnd = replacement.matchIndex + replacement.matchLength;
  let startLine = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (replacementStart >= lines[i].start && replacementStart < lines[i].end) { startLine = i; break; }
  }
  if (startLine === -1) throw new Error('Replacement range is outside the base content.');
  let endLine = startLine;
  while (endLine < lines.length && lines[endLine].end < replacementEnd) endLine += 1;
  if (endLine >= lines.length) throw new Error('Replacement range is outside the base content.');
  return { startLine, endLine: endLine + 1 };
}

function applyReplacements(content, replacements) {
  let result = content;
  for (let i = replacements.length - 1; i >= 0; i -= 1) {
    const replacement = replacements[i];
    result = result.substring(0, replacement.matchIndex) + replacement.newText
      + result.substring(replacement.matchIndex + replacement.matchLength);
  }
  return result;
}

function widenReplacementsToLines(originalContent, baseContent, replacements) {
  const originalLines = getLineSpans(originalContent);
  const baseLines = getLineSpans(baseContent);
  if (originalLines.length !== baseLines.length) {
    throw new Error('Cannot preserve unchanged lines because the base content has a different line count.');
  }
  const groups = [];
  const sorted = [...replacements].sort((a, b) => a.matchIndex - b.matchIndex);
  for (const replacement of sorted) {
    const range = getReplacementLineRange(baseLines, replacement);
    const current = groups[groups.length - 1];
    if (current && range.startLine < current.endLine) {
      current.endLine = Math.max(current.endLine, range.endLine);
      current.replacements.push(replacement);
      continue;
    }
    groups.push({ ...range, replacements: [replacement] });
  }
  return groups.map(group => {
    const groupStartOffset = baseLines[group.startLine].start;
    const groupEndOffset = baseLines[group.endLine - 1].end;
    const originalStart = originalLines[group.startLine].start;
    const slice = baseContent.slice(groupStartOffset, groupEndOffset);
    const shifted = group.replacements.map(item => ({
      matchIndex: item.matchIndex - groupStartOffset,
      matchLength: item.matchLength,
      newText: item.newText,
    }));
    return {
      matchIndex: originalStart,
      matchLength: originalLines[group.endLine - 1].end - originalStart,
      newText: applyReplacements(slice, shifted),
    };
  });
}

function fuzzyFindText(content, oldText) {
  const exactIndex = content.indexOf(oldText);
  if (exactIndex !== -1) {
    return { found: true, index: exactIndex, matchLength: oldText.length, usedFuzzyMatch: false, contentForReplacement: content };
  }
  const fuzzyContent = normalizeForFuzzyMatch(content);
  const fuzzyOldText = normalizeForFuzzyMatch(oldText);
  const fuzzyIndex = fuzzyContent.indexOf(fuzzyOldText);
  if (fuzzyIndex === -1) return { found: false, index: -1, matchLength: 0, usedFuzzyMatch: false, contentForReplacement: content };
  return { found: true, index: fuzzyIndex, matchLength: fuzzyOldText.length, usedFuzzyMatch: true, contentForReplacement: fuzzyContent };
}

function countOccurrences(content, oldText) {
  const fuzzyContent = normalizeForFuzzyMatch(content);
  const fuzzyOldText = normalizeForFuzzyMatch(oldText);
  if (!fuzzyOldText) return 0;
  return fuzzyContent.split(fuzzyOldText).length - 1;
}

function getNotFoundError(path, index, total) {
  return new Error(total === 1
    ? `Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`
    : `Could not find edits[${index}] in ${path}. The oldText must match exactly including all whitespace and newlines.`);
}
function getDuplicateError(path, index, total, occurrences) {
  return new Error(total === 1
    ? `Found ${occurrences} occurrences of the text in ${path}. The text must be unique. Please provide more context to make it unique.`
    : `Found ${occurrences} occurrences of edits[${index}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`);
}
function getEmptyOldTextError(path, index, total) {
  return new Error(total === 1 ? `oldText must not be empty in ${path}.` : `edits[${index}].oldText must not be empty in ${path}.`);
}
function getNoChangeError(path, total) {
  return new Error(total === 1
    ? `No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`
    : `No changes made to ${path}. The replacements produced identical content.`);
}

function applyEditsToNormalizedContent(normalizedContent, edits, path) {
  const normalizedEdits = edits.map(edit => ({
    oldText: normalizeToLF(edit.oldText),
    newText: normalizeToLF(edit.newText),
  }));
  for (let i = 0; i < normalizedEdits.length; i += 1) {
    if (!normalizedEdits[i].oldText.length) throw getEmptyOldTextError(path, i, normalizedEdits.length);
  }
  const initialMatches = normalizedEdits.map(edit => fuzzyFindText(normalizedContent, edit.oldText));
  const usedFuzzyMatch = initialMatches.some(match => match.usedFuzzyMatch);
  const replacementBaseContent = usedFuzzyMatch ? normalizeForFuzzyMatch(normalizedContent) : normalizedContent;
  const matchedEdits = [];
  for (let i = 0; i < normalizedEdits.length; i += 1) {
    const edit = normalizedEdits[i];
    const matchResult = fuzzyFindText(replacementBaseContent, edit.oldText);
    if (!matchResult.found) throw getNotFoundError(path, i, normalizedEdits.length);
    const occurrences = countOccurrences(replacementBaseContent, edit.oldText);
    if (occurrences > 1) throw getDuplicateError(path, i, normalizedEdits.length, occurrences);
    matchedEdits.push({
      editIndex: i,
      matchIndex: matchResult.index,
      matchLength: matchResult.matchLength,
      newText: edit.newText,
    });
  }
  matchedEdits.sort((a, b) => a.matchIndex - b.matchIndex);
  for (let i = 1; i < matchedEdits.length; i += 1) {
    const prev = matchedEdits[i - 1];
    const cur = matchedEdits[i];
    if (prev.matchIndex + prev.matchLength > cur.matchIndex) {
      throw new Error(`edits[${prev.editIndex}] and edits[${cur.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`);
    }
  }
  const baseContent = normalizedContent;
  const replacements = usedFuzzyMatch
    ? widenReplacementsToLines(normalizedContent, replacementBaseContent, matchedEdits)
    : matchedEdits;
  const newContent = applyReplacements(baseContent, replacements);
  if (baseContent === newContent) throw getNoChangeError(path, normalizedEdits.length);
  return { baseContent, newContent, replacements };
}

/* ---------------- compact diff generation ---------------- */

function countLineFeeds(text, start = 0, end = text.length) {
  let count = 0;
  for (let i = text.indexOf('\n', start); i !== -1 && i < end; i = text.indexOf('\n', i + 1)) count += 1;
  return count;
}

function lineStartBefore(text, offset) {
  return offset === 0 ? 0 : text.lastIndexOf('\n', offset - 1) + 1;
}

function getDiffWindows(baseContent, replacements) {
  const DIFF_WINDOW_MARGIN_LINES = 32;
  const windows = [];
  let offsetDelta = 0;
  let lineDelta = 0;
  let cursorOffset = 0;
  let cursorLine = 0;
  for (const replacement of replacements) {
    const matchEnd = replacement.matchIndex + replacement.matchLength;
    let start = lineStartBefore(baseContent, replacement.matchIndex);
    for (let i = 0; i < DIFF_WINDOW_MARGIN_LINES && start > 0; i += 1) start = lineStartBefore(baseContent, start - 1);
    let end = matchEnd;
    for (let i = 0; i <= DIFF_WINDOW_MARGIN_LINES && end < baseContent.length; i += 1) {
      const lineFeed = baseContent.indexOf('\n', i === 0 ? Math.max(matchEnd - 1, replacement.matchIndex) : end);
      end = lineFeed === -1 ? baseContent.length : lineFeed + 1;
    }
    const replacementOffsetDelta = replacement.newText.length - replacement.matchLength;
    const replacementLineDelta = countLineFeeds(replacement.newText) - countLineFeeds(baseContent, replacement.matchIndex, matchEnd);
    const previous = windows[windows.length - 1];
    if (previous && start <= previous.oldEnd) {
      previous.oldEnd = Math.max(previous.oldEnd, end);
      previous.newEnd = previous.oldEnd + offsetDelta + replacementOffsetDelta;
    } else {
      cursorLine += countLineFeeds(baseContent, cursorOffset, start);
      cursorOffset = start;
      windows.push({
        oldStart: start,
        oldEnd: end,
        oldLine: cursorLine,
        newStart: start + offsetDelta,
        newEnd: end + offsetDelta + replacementOffsetDelta,
        newLine: cursorLine + lineDelta,
      });
    }
    offsetDelta += replacementOffsetDelta;
    lineDelta += replacementLineDelta;
  }
  return windows;
}

function splitDiffLines(text) {
  const lines = String(text ?? '').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function diffLineOps(oldText, newText) {
  const a = splitDiffLines(oldText);
  const b = splitDiffLines(newText);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const n = midA.length;
  const m = midB.length;
  const ops = [];
  for (let i = 0; i < prefix; i += 1) ops.push({ type: 'same', line: a[i] });
  if (n * m <= 4000000) {
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) { ops.push({ type: 'same', line: midA[i] }); i += 1; j += 1; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ type: 'del', line: midA[i] }); i += 1; }
      else { ops.push({ type: 'add', line: midB[j] }); j += 1; }
    }
    while (i < n) { ops.push({ type: 'del', line: midA[i] }); i += 1; }
    while (j < m) { ops.push({ type: 'add', line: midB[j] }); j += 1; }
  } else {
    for (const line of midA) ops.push({ type: 'del', line });
    for (const line of midB) ops.push({ type: 'add', line });
  }
  for (let i = a.length - suffix; i < a.length; i += 1) ops.push({ type: 'same', line: a[i] });
  return ops;
}

function formatHunk(ops, oldStart, newStart, contextLines, width) {
  const changed = [];
  ops.forEach((op, index) => { if (op.type !== 'same') changed.push(index); });
  const output = [];
  let oldLine = oldStart;
  let newLine = newStart;
  let firstChangedLine;
  let lastShown = -1;
  for (let idx = 0; idx < ops.length; idx += 1) {
    const op = ops[idx];
    const isChange = op.type !== 'same';
    const nearChange = changed.some(ci => Math.abs(ci - idx) <= contextLines);
    if (!isChange && !nearChange) {
      if (lastShown !== -2 && changed.some(ci => ci < idx)) output.push(` ${''.padStart(width, ' ')} ...`);
      lastShown = -2;
      oldLine += 1;
      newLine += 1;
      continue;
    }
    if (isChange && firstChangedLine === undefined) firstChangedLine = newLine;
    const lineNum = String(op.type === 'del' ? oldLine : newLine).padStart(width, ' ');
    if (op.type === 'add') { output.push(`+${lineNum} ${op.line}`); newLine += 1; }
    else if (op.type === 'del') { output.push(`-${lineNum} ${op.line}`); oldLine += 1; }
    else { output.push(` ${lineNum} ${op.line}`); oldLine += 1; newLine += 1; }
    lastShown = idx;
  }
  return { output, firstChangedLine };
}

function generateEditDiff(path, baseContent, newContent, replacements, contextLines = 4) {
  const lineNumWidth = String(Math.max(baseContent.split('\n').length, newContent.split('\n').length)).length;
  const skipMarker = ` ${''.padStart(lineNumWidth, ' ')} ...`;
  const output = [];
  const patchHunks = [];
  let firstChangedLine;
  for (const window of getDiffWindows(baseContent, replacements)) {
    const oldText = baseContent.slice(window.oldStart, window.oldEnd);
    const newText = newContent.slice(window.newStart, window.newEnd);
    const ops = diffLineOps(oldText, newText);
    const shown = formatHunk(ops, window.oldLine + 1, window.newLine + 1, contextLines, lineNumWidth);
    if (firstChangedLine === undefined) firstChangedLine = shown.firstChangedLine;
    for (const line of shown.output) {
      if (output.length && output[output.length - 1] === skipMarker && line === skipMarker) continue;
      output.push(line);
    }
    // Unified patch hunk for this window.
    const oldLines = oldText.length ? oldText.split('\n') : [];
    const newLines = newText.length ? newText.split('\n') : [];
    const hunkLines = [];
    let oldCount = 0;
    let newCount = 0;
    for (const op of ops) {
      if (op.type === 'add') { hunkLines.push(`+${op.line}`); newCount += 1; }
      else if (op.type === 'del') { hunkLines.push(`-${op.line}`); oldCount += 1; }
      else { hunkLines.push(` ${op.line}`); oldCount += 1; newCount += 1; }
    }
    patchHunks.push(`@@ -${window.oldLine + 1},${oldCount} +${window.newLine + 1},${newCount} @@\n${hunkLines.join('\n')}`);
  }
  const patch = `--- ${path}\n+++ ${path}\n${patchHunks.join('\n')}`;
  return { diff: output.join('\n'), patch, firstChangedLine };
}

module.exports = {
  normalizeToLF,
  splitBom,
  normalizeForFuzzyMatch,
  applyEditsToNormalizedContent,
  applyReplacementsToOriginal,
  generateEditDiff,
};
