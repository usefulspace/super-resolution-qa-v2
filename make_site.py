"""Stage only the static front end for deployment. Run after build_static.py."""
from pathlib import Path
from shutil import copyfile
root = Path("site")
manifest = ["index.html","manual.html",".nojekyll","data/trained.js"] + [
    "assets/"+s for s in ["app.js","worker-bundle.js","area-worker.js","style.css","v5.css",
    "logo.svg","orbit.svg","mission-mark.svg","theos2-mission.png","SR-LICENSE.txt","vendor/polygon-clipping-license.md",
    "fonts/Inter-license.txt","fonts/Noto-license.txt","fonts/NotoSansThai-Bold.ttf","fonts/NotoSansThai-Regular.ttf",
    "fonts/inter-400.woff","fonts/inter-700.woff"]]
for item in manifest:
    if not Path(item).is_file(): raise SystemExit("Missing "+item)
root.mkdir(exist_ok=False)
for item in manifest:
    dest = root/item
    dest.parent.mkdir(exist_ok=True,parents=True)
    copyfile(item,dest)
print("Staged",len(manifest),"files in site/")
