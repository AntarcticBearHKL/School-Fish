'use strict';

// Control tool: pauses the block with a pending question until the user
// answers through /api/blocks/:id/resolve.
const question = {
  name: 'question',
  description: '向用户提出问题并等待回答。可选选项；没有可用输入时用户也会在对话中回答。',
  parameters: {
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            question: { type: 'string' },
            options: {
              type: 'array',
              items: { type: 'object', properties: { label: { type: 'string' }, description: { type: 'string' } } },
            },
          },
          required: ['question'],
        },
      },
    },
    required: ['questions'],
  },
  parallelSafe: false,
  requiresApproval: false,
  timeoutMs: 0,
  control: 'question',
};

module.exports = { question };
