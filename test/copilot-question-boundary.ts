/** Synthetic input only. No live prompt, reasoning, path, account or session recording. */
export const COPILOT_QUESTION_BOUNDARY = {
  prompt: 'Which format should be used?',
  choices: ['Compact', 'Expanded'],
  thoughtChunk: 'Synthetic internal note: ',
  thoughtFinal: 'Synthetic internal note: Compact and Expanded are possible formats.',
  prose: 'Which format would you like?',
  freeAnswer: 'Use the human supplied format',
} as const;
