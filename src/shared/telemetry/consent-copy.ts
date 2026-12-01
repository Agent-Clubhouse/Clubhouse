export const NEVER_SENT = [
  'Prompts, tasks, instructions and agent messages',
  'Terminal output, tool input and output',
  'File contents, diffs, commit messages and search queries',
  'File paths, repository URLs and branch names',
  'Project, agent and canvas names',
  'Error messages and raw stack traces (only sanitized frames)',
  'Hostnames, IP addresses, tokens and environment variables',
];

export const SENT = [
  'Exceptions and crash events, with the error type only',
  'Durations and outcomes of flows such as startup, agent spawn and updates',
  'Counts and timings, bucketed where needed',
  'App version, OS type and version, CPU architecture',
  'A random install ID you can reset, and a new ID each time Clubhouse runs',
];

