'use strict';

// Control tool: pauses the block with a pending question until the user
// answers through /api/blocks/:id/resolve.
const question = {
  name: 'question',
  description: 'Ask the user one or more questions and wait for the answers. Options are optional; the user can also answer in the conversation when no option fits.',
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
