/** Pure classifier for CI's private-session NetLog evidence; never used by the app. */
interface NetEvent {
  type: number;
  phase?: number;
  source?: { id: number; type: number };
  params?: Record<string, unknown>;
}
interface NetLog {
  constants: { logEventTypes: Record<string, number> };
  events: NetEvent[];
}
const resolver = (name: string) => /^(?:HOST_RESOLVER|DNS_TRANSACTION)/.test(name);
const dnsTask = (name: string) => /HOST_RESOLVER.*(?:DNS_TASK|SYSTEM_TASK)/.test(name);
function hostOf(value: string): string {
  try {
    if (/^(?:about|file|clubhouse[^:]*):/.test(value)) return value.split(':')[0] + ':';
    const url = new URL(value.includes('://') ? value : 'https://' + value);
    return url.hostname
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
      .toLowerCase();
  } catch {
    return value.toLowerCase();
  }
}
function category(host: string): 'proxy' | 'literal-ip' | 'local-scheme' | 'hostile' | 'other' | 'unattributed' {
  if (host === '<unattributed>') return 'unattributed';
  if (host === '127.0.0.1' || host === '::1') return 'proxy';
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || (/^[a-f0-9:]+$/i.test(host) && host.includes(':'))) return 'literal-ip';
  if (/^(?:about|file|clubhouse[^:]*):$/.test(host) || host.endsWith('.html-preview.invalid')) return 'local-scheme';
  if (host === 'html-preview-test.invalid' || host.endsWith('.html-preview-test.invalid')) return 'hostile';
  return 'other';
}
export function classifyHtmlPreviewNetlog(log: NetLog) {
  const names = new Map(Object.entries(log.constants.logEventTypes).map(([name, id]) => [id, name]));
  const key = (source: NetEvent['source']) => (source && source.id > 0 ? `${source.type}:${source.id}` : undefined);
  const events = log.events.filter((event) => resolver(names.get(event.type) || ''));
  const sources = new Set(events.map((event) => key(event.source)).filter((value): value is string => !!value));
  const parent = new Map<string, string>();
  const root = (key: string): string => {
    let current = key;
    while (parent.has(current)) current = parent.get(current)!;
    return current;
  };
  const join = (a: string, b: string) => {
    const left = root(a),
      right = root(b);
    if (left !== right) parent.set(left, right);
  };
  const dependencies = (value: unknown): string[] => {
    if (!value || typeof value !== 'object') return [];
    return Object.entries(value).flatMap(([name, child]) =>
      name === 'source_dependency'
        ? [key(child as NetEvent['source'])].filter((value): value is string => !!value)
        : dependencies(child),
    );
  };
  for (const event of events) {
    const from = key(event.source);
    if (from) for (const to of dependencies(event.params)) if (sources.has(to)) join(from, to);
  }
  const hosts = new Map<string, Set<string>>();
  for (const event of events) {
    const source = key(event.source);
    if (!source) continue;
    const group = root(source),
      values = hosts.get(group) || new Set<string>();
    for (const [name, value] of Object.entries(event.params || {}))
      if (/^(?:host|hostname|host_name|host_port_pair|dns_name)$/.test(name)) {
        if (typeof value === 'string') values.add(hostOf(value));
        else if (value && typeof value === 'object' && 'host' in value && typeof value.host === 'string')
          values.add(hostOf(value.host));
      }
    hosts.set(group, values);
  }
  const byHost: Record<
    string,
    { category: ReturnType<typeof category>; events: Record<string, number>; reachesDnsTask: boolean }
  > = {};
  let dnsTransactions = 0,
    hostileDnsTasks = 0,
    unattributedDnsTasks = 0,
    sockets = 0;
  for (const event of events) {
    const name = names.get(event.type) || '',
      source = key(event.source),
      assigned = source ? hosts.get(root(source)) : undefined;
    const actual = assigned?.size ? [...assigned] : ['<unattributed>'];
    // Count every transaction phase, including cache-independent and unattributed events.
    if (/^DNS_TRANSACTION(?:_|$)/.test(name)) dnsTransactions++;
    for (const host of actual) {
      const row = byHost[host] || (byHost[host] = { category: category(host), events: {}, reachesDnsTask: false });
      row.events[name] = (row.events[name] || 0) + 1;
      if (dnsTask(name) || /^DNS_TRANSACTION/.test(name)) {
        row.reachesDnsTask = true;
        if (row.category === 'hostile') hostileDnsTasks++;
        if (row.category === 'unattributed' || row.category === 'other') unattributedDnsTasks++;
      }
    }
  }
  for (const event of log.events)
    if (
      /TCP_CONNECT|UDP_CONNECT|SOCKET_ALIVE/.test(names.get(event.type) || '') &&
      JSON.stringify(event.params || {}).includes('.html-preview-test.invalid')
    )
      sockets++;
  return { byHost, resolverEvents: events.length, dnsTransactions, hostileDnsTasks, unattributedDnsTasks, sockets };
}
