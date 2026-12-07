#!/usr/bin/env python3
"""Background removal for the whiteboard: removebg.py <in-image> <out.png>
Uses rembg with the locally cached bria-rmbg model; crops to the subject bbox + 10 px padding.
Prints one JSON line: {"ok":true,"w":..,"h":..} or {"ok":false,"error":"..."}"""
import json, os, sys
os.environ.setdefault('U2NET_HOME', os.path.expanduser('~/.rembg/models/bria-rmbg'))
os.environ.setdefault('OMP_NUM_THREADS', '2')

def main():
    src, dst = sys.argv[1], sys.argv[2]
    from PIL import Image
    from rembg import remove, new_session
    model = os.environ.get('REMBG_MODEL', 'bria-rmbg')
    try:
        session = new_session(model)
    except Exception:
        session = None
    im = Image.open(src)
    im.load()
    if im.mode not in ('RGB', 'RGBA'):
        im = im.convert('RGBA')
    out = remove(im, session=session) if session is not None else remove(im)
    if out.mode != 'RGBA':
        out = out.convert('RGBA')
    bbox = out.getbbox()
    if not bbox:
        print(json.dumps({'ok': False, 'error': 'no foreground subject found'})); return 3
    pad = 10
    l, t, r, b = bbox
    out = out.crop((max(0, l - pad), max(0, t - pad), min(out.width, r + pad), min(out.height, b + pad)))
    tmp = dst + '.tmp.png'
    out.save(tmp, 'PNG', optimize=True)
    os.replace(tmp, dst)
    print(json.dumps({'ok': True, 'w': out.width, 'h': out.height, 'src_w': im.width, 'src_h': im.height, 'bbox': [max(0, l - pad), max(0, t - pad)]}))
    return 0

if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as e:
        print(json.dumps({'ok': False, 'error': f'{type(e).__name__}: {e}'})); sys.exit(1)
