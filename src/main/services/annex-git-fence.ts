/** The authority check is synchronous and runs after the final target I/O. */
export function gitEffectFence(original: { projectPath: string; cwd: string }, authority: () => boolean,
  resolve: () => Promise<{ projectPath: string; cwd: string } | null>): () => Promise<void> {
  return async () => {
    if (!authority()) throw new Error('git_authorization_changed');
    const current = await resolve();
    if (!authority()) throw new Error('git_authorization_changed');
    if (!current || current.projectPath !== original.projectPath || current.cwd !== original.cwd) throw new Error('git_target_changed');
  };
}
