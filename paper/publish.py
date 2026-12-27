#!/usr/bin/env python3
"""Copy the PDF to the site and write paper.json (contents list and abstract) for the /paper page."""
import re, json, os, shutil, subprocess
H = os.path.dirname(os.path.abspath(__file__)); D = os.path.join(H, '..', 'site', 'dist')
def plain(s):
    s = re.sub(r'\\VOL\{?\}?', 'VOL', s); s = re.sub(r'\\code\{([^}]*)\}', r'\1', s); s = s.replace('{,}', ',').replace('~', ' ').replace('\\%', '%').replace('\\$', '$').replace('``', '“').replace("''", '”')
    return re.sub(r'\s+', ' ', re.sub(r'\\[a-zA-Z]+\s?|[{}]', '', s)).strip()
toc = []
for l in open(H + '/volition.toc'):
    m = re.match(r'\\contentsline \{(section|subsection)\}\{\\numberline \{([^}]*)\}(.*)\}\{(\d+)\}\{', l)
    if m: toc.append(dict(n=m[2], title=plain(m[3]), page=int(m[4]), level=1 if m[1] == 'section' else 2))
abstract = open(H + '/sec/abstract.tex').read().split('\\end{center}')[1]
pages = int(re.search(r'Pages:\s+(\d+)', subprocess.run(['pdfinfo', H + '/volition.pdf'], capture_output=True, text=True).stdout)[1])
shutil.copy(H + '/volition.pdf', D + '/volition.pdf')
old = json.load(open(D + '/paper.json')) if os.path.exists(D + '/paper.json') else {}
out = dict(title='Volition: A Proof-of-History Network for Autonomous Agents', date='27 December 2026', pages=pages, kb=round(os.path.getsize(H + '/volition.pdf') / 1024), abstract=[plain(abstract)], toc=toc)
if old.get('source'): out['source'] = old['source']
json.dump(out, open(D + '/paper.json', 'w'), ensure_ascii=False, indent=1); print(pages, 'pages', len(toc), 'entries', out['abstract'][0][:120])
