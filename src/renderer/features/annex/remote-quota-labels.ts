/** Only public pool names may appear in paired views, including accessible names. */
export function remoteQuotaGroupName(id: unknown, index: number): string {
  if (id === 'Gemini Models') return 'Gemini Models';
  if (id === 'Claude and GPT models' || id === 'Claude/GPT') return 'Claude/GPT';
  return `Model group ${index + 1}`;
}
