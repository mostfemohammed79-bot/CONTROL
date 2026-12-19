import json, io
d = {}
for f in ["dict-launch-1.json","dict-launch-2.json","dict-site.json"]:
    part = json.load(open(f, encoding="utf-8"))
    for k,v in part.items():
        if k in d: d[k].update(v)
        else: d[k]=v
patterns = json.load(open("patterns.json", encoding="utf-8"))
core = open("i18n.core.js", encoding="utf-8").read()
out = "/* CONTROL language layer — generated, edit src/ then rebuild */\n"
out += "window.CONTROL_I18N = " + json.dumps(d, ensure_ascii=False, indent=0) + ";\n"
out += "window.CONTROL_I18N_PATTERNS = " + json.dumps(patterns, ensure_ascii=False, indent=0) + ";\n"
out += core
open("../i18n.js","w",encoding="utf-8").write(out)
print("keys", len(d), "bytes", len(out))
# sanity: every entry has all 10 languages
langs = ["en","es","pt","id","fr","tr","hi","ru","de","vi"]
bad = [k for k,v in d.items() if any(l not in v for l in langs)]
print("incomplete:", bad)
