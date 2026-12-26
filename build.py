"""Build a Songloft source plugin using Python 3, without bundling user data."""
import json, hashlib, zipfile
from pathlib import Path
base = Path(__file__).resolve().parent
manifest = json.loads((base/'plugin.json').read_text())
entry = b'(()=>{\n"use strict";\n'+ b'\n'.join((base/(name+'.js')).read_bytes() for name in ['policy','routing','home','protocol','agent','main']) + b'\n})();\n'
manifest['entryHash'] = hashlib.sha256(entry).hexdigest()
dest = base/'dist'/'miot-copilot.jsplugin.zip'
dest.parent.mkdir(exist_ok=True)
files = {'main.js':entry, 'static/'+manifest['icon']:(base/'static'/manifest['icon']).read_bytes(),
         'static/material-icons.LICENSE':(base/'material-icons.LICENSE').read_bytes()}
# The host serves JS/CSS as immutable for one year, even across upgrades.
html=(base/'static/index.html').read_text()
html=html.replace('__ICON__',(base/'static'/manifest['icon']).read_text().strip())
for name in ['static/app.js','static/style.css']:
    content=(base/name).read_bytes()
    if name=='static/app.js':
        content=b'"use strict";\n'+(base/'policy.js').read_bytes()+b'\n'+content
    digest=hashlib.sha256(content).hexdigest()[:16]
    stem, ext=name.rsplit('.',1)
    target=f'{stem}.{digest}.{ext}'
    assert html.count(name)==1
    html=html.replace(name,target)
    files[target]=content
files['static/index.html']=html.replace('__VERSION__',manifest['version']).encode()
canonical=''.join(name+'\n'+hashlib.sha256(files[name]).hexdigest()+'\n' for name in sorted(files))
manifest['zipHash']=hashlib.sha256(canonical.encode()).hexdigest()
files['plugin.json']=json.dumps(manifest,ensure_ascii=False).encode()
with zipfile.ZipFile(dest, 'w') as out:
    for name, data in files.items():
        out.writestr(zipfile.ZipInfo(name),data,zipfile.ZIP_DEFLATED)
print(dest)
