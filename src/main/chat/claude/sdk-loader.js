// The Claude Agent SDK (~1.15 MB minified) is its own lazy chunk, only
// evaluated when a chat session actually uses the SDK transport.
//
// The SDK's per-platform CLI binaries (optionalDependencies, ~250 MB each) are
// never reached: the transport always sets `pathToClaudeCodeExecutable` to the
// user's own `claude`, and the SDK only resolves its bundled binary when that
// option is missing.

export function loadClaudeAgentSdk() {
  return import(/* webpackChunkName: "claude-agent-sdk" */ '@anthropic-ai/claude-agent-sdk');
}
