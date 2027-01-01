'use strict';

// Converts screenshot metadata stored on a tool_result item into a user message
// with image parts for the next model request. Screenshots are stored as files
// under the TMF data directory and only loaded when messages are rebuilt, so
// the block transcript itself stays small.
const fs = require('node:fs');
const connection = require('../db/connection');

function resultImageMessages(result) {
  const images = Array.isArray(result?.images) ? result.images : [];
  if (!images.length) return [];
  const parts = [{
    type: 'text',
    text: `Screenshots attached for the ${result.name || 'tool'} result above (${images.length}). Read the visual annotations together with the JSON instruction and annotation list.`,
  }];
  let added = 0;
  for (const image of images.slice(0, 12)) {
    const rel = String(image?.path || '').trim();
    if (!rel) continue;
    try {
      const abs = connection.dataPath(rel);
      const data = fs.readFileSync(abs).toString('base64');
      if (!data) continue;
      const mime = String(image.mime || 'image/jpeg');
      parts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${data}` } });
      added += 1;
    } catch (_) {}
  }
  if (!added) return [];
  return [{ role: 'user', content: parts }];
}

module.exports = { resultImageMessages };
