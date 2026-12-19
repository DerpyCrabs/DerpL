"""Check the capability on public DerpL declarations, including C imports."""
import re
import sys
from pathlib import Path

TOKEN = re.compile(r"""//[^\n]*|/\*[\s\S]*?\*/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\\n])+'|\w+|[^\s]""")
OPEN = {'(': ')', '[': ']', '{': '}'}
# Integer handles cannot be distinguished from counts by type alone.
ADDRESS = re.compile(r'(?:\w+_)?(?:addr|address|ptr|proxy|iface|display|listener|userdata|user_data|callback|surface|ctx|handle|offer|opaque|pointer)')


def end(tokens, i):
    stack = [OPEN[tokens[i]]]
    while stack:
        i += 1
        if tokens[i] in OPEN:
            stack.append(OPEN[tokens[i]])
        elif tokens[i] == stack[-1]:
            stack.pop()
    return i


def used_as_address(name, body):
    # Follow local copies and parenthesized values up to a cast. The audit
    # intentionally does not infer a pointer from the type of a count.
    aliases = {name}
    for i, word in enumerate(body):
        if word not in aliases:
            continue
        j = i + 1
        while j < len(body) and body[j] == ')':
            j += 1
        if body[j:j+2] in (['as', '*'], ['as', 'fn']):
            return True
        if i >= 4 and body[i-3:i] == [':', 'usize', '=']:
            aliases.add(body[i-4])
        elif i >= 2 and body[i-1] == '=' and body[i-2].isidentifier():
            aliases.add(body[i-2])
    return False


def unsafe(args, body, foreign):
    for i, token in enumerate(args):
        if token != ':':
            continue
        if args[i+1] == '*':
            return True
        if args[i+1] != 'usize':
            continue
        name = args[i-1]
        if ADDRESS.fullmatch(name) or (foreign and name not in ('size', 'nmemb')):
            return True
        if used_as_address(name, body):
            return True
    return False


def violations(source):
    matches = [m for m in TOKEN.finditer(source) if not m[0].startswith(('//', '/*'))]
    t = [m[0] for m in matches]
    for i, word in enumerate(t):
        if word != 'pub' or t[i+1] != 'fn':
            continue
        j = i + 3
        if t[j] == '[':
            j = end(t, j) + 1
        k = end(t, j)
        args = t[j+1:k]
        if '*' not in args and 'usize' not in args:
            continue
        p = k + 1
        while t[p] not in ('{', ';', 'can', 'requires', 'ensures', 'where', '='):
            p = end(t, p) + 1 if t[p] in OPEN else p + 1
        if t[p] == 'can':
            q = end(t, p+1)
            if 'RawPtr' in t[p+2:q]:
                continue
            p = q + 1
        while t[p] not in ('{', ';'):
            p = end(t, p) + 1 if t[p] in OPEN else p + 1
        body = t[p+1:end(t, p)] if t[p] == '{' else []
        if unsafe(args, body, t[p] == ';'):
            yield source.count('\n', 0, matches[i].start()) + 1, t[i+2]


if __name__ == '__main__':
    failed = False
    for root in sys.argv[1:] or [Path(__file__).resolve().parents[1] / d for d in ('libs', 'std')]:
        for path in sorted(Path(root).rglob('*.derp')):
            for line, name in violations(path.read_text()):
                print(f'{path}:{line}: {name} requires can(RawPtr)')
                failed = True
    sys.exit(failed)
