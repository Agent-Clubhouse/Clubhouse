#!/usr/bin/env python3
"""Read-only #6004 Phase 4 source ratchets. Default reads committed HEAD, never executes TypeScript."""
import argparse
import collections
import functools
import hashlib
import json
import re
import subprocess

BASE = '98c68f38cd243f2167df4b4d7ff0443273e45acf'
parser = argparse.ArgumentParser()
parser.add_argument('--ref', default='HEAD')
parser.add_argument('--worktree', action='store_true', help='Pre-commit source inspection only; final proof must omit this flag.')
args = parser.parse_args()

def git(*command):
    return subprocess.check_output(['git', *command], text=True)

files = git('ls-tree', '-r', '--name-only', args.ref).splitlines()
if args.worktree:
    files += git('ls-files', '--others', '--exclude-standard').splitlines()
files = sorted(set(files))

@functools.lru_cache(None)
def read(file):
    if args.worktree:
        with open(file, encoding='utf-8', newline='') as source:
            return source.read()
    return git('show', f'{args.ref}:{file}')

def sha(text):
    return hashlib.sha256(text.replace('\r\n', '\n').encode('utf-8')).hexdigest()

failures = []
results = {}

def record(name, issues, **metrics):
    results[name] = {**metrics, 'violations': len(issues)}
    failures.extend(f'{name}: {issue}' for issue in issues)

text = read('src/shared/settings-capability-inventory.ts')
inventory = json.loads(text[text.index('{'):text.rfind('}') + 1])
for family in ['surfaceSources', 'contractSources']:
    rows = inventory[family]
    duplicate = [file for file, count in collections.Counter(row['file'] for row in rows).items() if count > 1]
    mismatch = [row['file'] for row in rows if sha(read(row['file'])) != row['sha256']]
    record(family, duplicate + mismatch, count=len(rows), duplicates=len(duplicate), mismatches=len(mismatch))

# Token boundaries reproduce getText() for the closed generic field expressions; no JS/TS is evaluated.
TOKEN = re.compile(r'//[^\n]*|/\*[\s\S]*?\*/|\'(?:\\.|[^\'\\])*\'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|[A-Za-z_$][\w$]*|[^\s]', re.M)

def tokens(source):
    return [(m.group(), m.start(), m.end()) for m in TOKEN.finditer(source) if not m.group().startswith(('//', '/*'))]

def elements(source, opening):
    ts = tokens(source)
    start = next(i for i, token in enumerate(ts) if token[1] == opening)
    stack = [ts[start][0]]
    first = start + 1
    out = []
    matching = {']': '[', '}': '{', ')': '('}
    for i in range(first, len(ts)):
        value = ts[i][0]
        if value in ['[', '{', '(']:
            stack.append(value)
        elif value in matching:
            assert stack and stack[-1] == matching[value], 'Unexpected static delimiter'
            stack.pop()
            if not stack:
                if i > first:
                    out.append(source[ts[first][1]:ts[i-1][2]])
                return out
        elif value == ',' and len(stack) == 1:
            if i > first:
                out.append(source[ts[first][1]:ts[i-1][2]])
            first = i + 1
    raise AssertionError('Unclosed static expression')

service = read(inventory['genericReadContract']['service'])
actual = {}
duplicates = []
for match in re.finditer(r'const\s+(?:AGENT|PROJECT|APP)_SECTIONS[^=]*=\s*(\[)', service):
    for section in elements(service, match.start(1)):
        name = re.search(r"\bname:\s*'([^']+)'", section).group(1)
        fields = re.search(r'\bfields:\s*(\[)', section)
        for field in elements(section, fields.start(1)):
            if field.startswith('['):
                key = re.match(r"\[\s*'([^']+)'", field).group(1)
            elif field.startswith('orchestrationField('):
                key = re.findall(r"'([^']+)'", field)[1]
            elif field == 'connectToDispatcherField()':
                key = 'connect_to_dispatcher'
            else:
                raise AssertionError('Unknown generic field generator')
            identifier = f'{name}.{key}'
            if identifier in actual:
                duplicates.append(identifier)
            actual[identifier] = sha(field)
expected = {row['id']: row['readerSha256'] for row in inventory['genericKeys']}
mismatch = sorted(key for key in set(actual) | set(expected) if actual.get(key) != expected.get(key))
record('genericKeys', mismatch + duplicates, count=len(actual), expected=len(expected), duplicates=len(duplicates), mismatches=len(mismatch), extras=len(set(actual)-set(expected)))

classified = {row['file'] for row in inventory['surfaceSources']}
review_files = [file for file in files if any(file.startswith(root + '/') for root in inventory['reviewRoots']) and re.search(r'\.tsx?$', file) and not re.search(r'\.(test|qa)\.tsx?$', file)]
record('reviewRoots', [file for file in review_files if file not in classified], count=len(review_files))
component_issues = []
for review in inventory['fieldReviews']:
    for part in [review] + review.get('renders', []):
        names = part.get('components', [part.get('component')])
        source = read(part['source'])
        declarations = re.findall(r'\bfunction\s+([A-Z][A-Za-z0-9_]*)\s*(?:<[^>{}]*>)?\s*\(', source)
        missing = set(names) - set(declarations)
        extras = set(declarations) - set(names) if 'components' in part else set()
        if missing or extras:
            component_issues.append({'file': part['source'], 'missing': sorted(missing), 'extras': sorted(extras)})
record('reviewedComponents', component_issues, reviews=len(inventory['fieldReviews']))

ipc = read('src/shared/ipc-channels.ts')
channels = re.findall(r"\b[A-Z][A-Z0-9_]*:\s*['\"]([^'\"]+)['\"]", ipc)
parity_source = read('src/shared/remote-parity-inventory.ts')
parity_source = parity_source[parity_source.index('export const REMOTE_PARITY_INVENTORY'):parity_source.index('export const REMOTE_APPROVAL_CLASSES')]
parity = re.findall(r'^\s*[\'"]([^\'\"]+)[\'"]:\s*\{', parity_source, re.M)
duplicate_ipc = [c for c,n in collections.Counter(channels).items() if n > 1]
duplicate_parity = [c for c,n in collections.Counter(parity).items() if n > 1]
missing = sorted(set(channels)-set(parity)); extra = sorted(set(parity)-set(channels))
record('ipcParity', duplicate_ipc + duplicate_parity + missing + extra, channels=len(channels), rows=len(parity), missing=len(missing), extra=len(extra), duplicates=len(duplicate_ipc)+len(duplicate_parity))

# Exact normalized route algorithm from annex-telemetry.ts; grouped operations and query tails are closed rewrites.
def route_template(method, path):
    path = re.sub(r'^\^|\$$', '', path)
    path = re.sub(r'\((?:\?:)?\\\?[^()]*\)\?$', '', path)
    path = re.sub(r'\(\[\^/\]\+\?\)|\(\[\^/\]\+\)|\(\[\^/\?\]\+\)|\(\[\^/\?#\]\+\)', ':id', path)
    path = re.sub(r'\(stage\|[^)]*\)', ':op', path)
    path = re.sub(r'\(([a-z-]+)\)', r'\1', path).replace(r'\/', '/')
    path = path.replace('managed-skills/(?:new|parts/:id)', 'managed-skills/:part').replace('managed-mcps/(?:new|parts/:id)', 'managed-mcps/:part')
    path = re.sub(r'(/managed-(?:skills|mcps)/:part/stages/:id/chunks)\\\?offset=\(\[0-9\]\+\)$', r'\1', path)
    path = re.sub(r'(/voice/group/hosts)\\\?sessionId=\(\[A-Za-z0-9_\]\+\)$', r'\1', path)
    path = re.sub(r'/git/\([^)]*\)', '/git/:op', path)
    return method+' '+path

server = read('src/main/services/annex-server.ts')
route_table = server[server.index('const ANNEX_HTTP_ROUTE_TABLE'):]
route_table = route_table[:route_table.index('\n];')]
routes = re.findall(r"method:\s*'([A-Z]+)',\s*pattern:\s*/(.*)/[a-z]*,\s*handler:", route_table)
attrs = read('src/shared/telemetry/attributes.ts')
route_attrs = attrs[attrs.index("annexRoute: enumAttr("):]
route_attrs = route_attrs[:route_attrs.index(']),')]
allowed = set(re.findall(r"'((?:GET|POST|PATCH|DELETE|PUT|HEAD|OPTIONS) [^']+)'", route_attrs))
missing_routes = sorted(set(route_template(method, pattern) for method,pattern in routes)-allowed)
record('annexRoutes', missing_routes, registered=len(routes), allowed=len(allowed), missing=len(missing_routes))

fixture = 'test/fixtures/annex-mobile/provider-control-v2.json'
record('protectedFixture', [] if read(fixture) == git('show', f'{BASE}:{fixture}') else [fixture])

changed = git('diff', '--name-only', BASE, args.ref).splitlines() if not args.worktree else git('diff', '--name-only', BASE).splitlines()+git('ls-files','--others','--exclude-standard').splitlines()
changed = sorted(set(file for file in changed if file.endswith(('.ts','.tsx'))))
forbidden = []
catch_issues = []
mock_issues = []
for file in changed:
    source = read(file)
    if args.worktree and file not in git('ls-files').splitlines():
        added = source
    else:
        command = ['diff','--unified=0',BASE] + ([] if args.worktree else [args.ref]) + ['--',file]
        added = '\n'.join(line[1:] for line in git(*command).splitlines() if line.startswith('+') and not line.startswith('+++'))
    for label, pattern in [('array.at',r'\.at\s*\('),('Object.hasOwn',r'Object\.hasOwn\s*\('),('any cast',r'\bas\s+any\b'),('bare typed mock',r'\b(?:const|let)\s+\w+\s*:\s*[^\n=]+=\s*vi\.fn\(\)'),('unannotated empty array',r'\b(?:const|let)\s+\w+\s*=\s*\[\s*\]'),('tiny TSX text',r'text-\[(?:10|11)px\]'),('unfinished marker',r'\b(?:TODO|FIXME)\b')]:
        if re.search(pattern,added): forbidden.append(f'{file}: {label}')
    if 'use' in source and file.endswith('.tsx'):
        if re.search(r'\buse\w*Store\(\s*\w+\s*=>\s*\(\s*\{',added): forbidden.append(f'{file}: selector allocation')
    for match in re.finditer(r'\bcatch\s*(?:\([^)]*\))?\s*(\{)', added):
        following = added[match.start():]
        # All new catches carry an explicit reason or a throw/report in their bounded first block.
        first = following[:following.find('}', following.find('{')) + 1]
        if not re.search(r'telemetry-exempt:\s*\S|\bthrow\b|\btel\.|reportMainProcessError|reportChromeActionFailed', first):
            catch_issues.append(file)
    if re.search(r'\\(?:u00(?:0[0-9a-f]|1[0-9a-f]|7f)|x(?:0[0-9a-f]|1[0-9a-f]|7f))', added, re.I):
        forbidden.append(f'{file}: control-regex escape requires review')
    if re.search(r'vi\.spyOn\(\s*(?:fs|fsp)', added): mock_issues.append(f'{file}: ESM fs spy')
    if file not in git('ls-tree','-r','--name-only',BASE).splitlines() and '.test.' in file:
        initializers = re.findall(r'beforeEach\([\s\S]*?\n\}\);', source)
        fresh = sum(block.count('vi.fn') for block in initializers)
        if source.count('vi.fn') > fresh: mock_issues.append(f'{file}: mock outside fresh beforeEach')
record('newSourcePatterns', forbidden, files=len(changed))
record('newCatchPolicies', catch_issues)
record('newMockPolicies', mock_issues)

out_of_scope = [file for file in changed if file.startswith(('src/main/services/actions/', 'src/main/services/agent-artifact/', 'src/renderer/chrome/'))
    or file == 'webpack.main.config.ts']
record('scope', out_of_scope)
if not args.worktree:
    record('commitShape', [] if git('rev-parse', args.ref+'^').strip() == BASE and git('rev-list','--count',BASE+'..'+args.ref).strip() == '1' else ['Not one commit directly atop required base'])
    record('worktree', [] if not git('status','--porcelain').strip() else ['Worktree is not clean'])
    checked = subprocess.run(['git','diff','--check','origin/main',args.ref],capture_output=True,text=True)
    record('diffCheck', [] if checked.returncode == 0 else [checked.stdout+checked.stderr])

# The assignment intentionally prohibits execution of npm, vitest, tsc, ESLint, Playwright, and Electron.
print(json.dumps({'ref':args.ref,'worktree':args.worktree,'results':results,'failures':failures,
    'deferred':['hosted CI/test/typecheck/lint','independent exact-head review','native confinement/atomic cleanup admission','live provider/platform and desktop/phone/paired-host acceptance']},indent=2))
raise SystemExit(1 if failures else 0)
