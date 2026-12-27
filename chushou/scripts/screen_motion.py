"""Measure screen-space translation on textured blocks within a single shot."""
from math import hypot
from statistics import median
from PIL import Image, ImageChops, ImageDraw, ImageFilter

GRID = (8, 8)
SIZE = (96, 96)


def matches(first, second):
    # Each cell measures the mean absolute difference at candidate offsets.
    # A border around the grid prevents wrapped pixels from entering a match.
    cells = [[] for _ in range(64)]
    template = first.crop((8, 8, 88, 88))
    texture = first.filter(ImageFilter.FIND_EDGES).crop((8, 8, 88, 88)).resize(GRID, Image.Resampling.BOX)
    for dy in range(-8, 9, 2):
        for dx in range(-8, 9, 2):
            shifted = second.crop((8+dx, 8+dy, 88+dx, 88+dy))
            difference = ImageChops.difference(template, shifted)
            costs = difference.resize(GRID, Image.Resampling.BOX).getdata()
            for cell, cost in zip(cells, costs):
                cell.append((cost, dx, dy))
    points = []
    for i, candidates in enumerate(cells):
        if texture.getpixel((i % 8, i // 8)) < 4:
            continue
        error, dx, dy = min(candidates, key=lambda v: (v[0], abs(v[1])+abs(v[2])))
        other = min(e for e,x,y in candidates if max(abs(x-dx), abs(y-dy)) >= 4)
        if error > 24 or other < error*1.16+2 or max(abs(dx),abs(dy)) == 8:
            continue
        points.append((13+10*(i%8), 13+10*(i//8), dx, dy))
    return points


def measure(points):
    # Use spatially distributed outer blocks. A large moving actor in the
    # centre or a static subtitle strip should not decide the reference motion.
    outer = [p for p in points if (p[0]<30 or p[0]>66 or p[1]<30) and p[1]<73]
    if len(outer)<5:
        return None
    best = max(([p for p in outer if hypot(p[2]-u,p[3]-v)<=2.1]
                for _,_,u,v in outer), key=len)
    if len(best)<max(5, len(outer)*.60) or max(p[0] for p in best)-min(p[0] for p in best)<40 or max(p[1] for p in best)-min(p[1] for p in best)<20:
        return None
    return median(p[2] for p in best), median(p[3] for p in best), len(best)


def scale_markers(first, last):
    """Re-identify textured patches at multiple sizes between two decoded frames."""
    # Work at a fixed cost independent of the source resolution. Select two
    # pairs outside and inside the centre; a patch is not a person detector.
    first=first.convert('L').resize((128,128))
    last=last.convert('L').resize((128,128))
    anchors=[(30,33),(96,33),(62,44),(64,66)]
    markers=[]
    for x,y in anchors:
        template=first.resize((10,10),Image.Resampling.BILINEAR,(x-10,y-10,x+10,y+10))
        contrast=template.getextrema()
        if contrast[1]-contrast[0]<42:
            continue
        candidates=[]
        for radius in (7,8,9,10,11,12,14,16):
            best=None
            for v in range(y-20,y+21,2):
                for u in range(x-20,x+21,2):
                    if min(u,v)<radius or max(u,v)+radius>128:
                        continue
                    patch=last.resize((10,10),Image.Resampling.BILINEAR,(u-radius,v-radius,u+radius,v+radius))
                    error=ImageChops.difference(template,patch).resize((1,1),Image.Resampling.BOX).getpixel((0,0))
                    rank=(error,abs(u-x)+abs(v-y),u,v)
                    if best is None or rank<best:
                        best=rank
            if best:candidates.append((*best,radius))
        error,_,u,v,radius=min(candidates,key=lambda row:(row[0],abs(row[-1]-10),row[1]))
        alternative=min(row[0] for row in candidates if abs(row[-1]-radius)>=2)
        if error>19 or alternative<error*1.18+2 or max(abs(u-x),abs(v-y))==20:
            continue
        markers.append({'from_pct':[round(x*100/128),round(y*100/128)],
                        'to_pct':[round(u*100/128),round(v*100/128)],'size_ratio':radius/10})
    return markers


def screen_motion(frames, folder, number):
    if len(frames)<2:
        return {'status':'insufficient_frames'}
    # Keep adjacent frames for matching, even when sampling a long shot.
    count=min(10,len(frames)-1)
    indexes=[round(i*(len(frames)-2)/max(1,count-1)) for i in range(count)]
    rows=[]
    for i in indexes:
        a,b=frames[i:i+2]
        if not 0 < b['decoded_pts_seconds']-a['decoded_pts_seconds'] <= .4:
            continue
        with Image.open(a['path']) as f, Image.open(b['path']) as g:
            points=matches(f.convert('L').resize(SIZE),g.convert('L').resize(SIZE))
        ref=measure(points)
        row={'pts':[a['decoded_pts_seconds'],b['decoded_pts_seconds']], 'reference':None}
        if ref:
            dx,dy,support=ref
            row['reference']={'dx_pct':round(dx*100/96,2),'dy_pct':round(dy*100/96,2),'blocks':support}
            residual=[(x,y,u-dx,v-dy) for x,y,u,v in points if y<73 and hypot(u-dx,v-dy)>=3]
            # Require neighbours with similar residual displacement.
            group=max(([p for p in residual if hypot(p[0]-x,p[1]-y)<=24 and hypot(p[2]-u,p[3]-v)<=2.1]
                       for x,y,u,v in residual),key=len,default=[])
            if len(group)>=3:
                row['local']={'center_pct':[round(median(p[k] for p in group)*100/96) for k in (0,1)],
                              'relative_delta_pct':[round(median(p[k] for p in group)*100/96,2) for k in (2,3)],'blocks':len(group)}
        rows.append(row)
    # A two-column time strip keeps each subject larger than a four-wide sheet.
    n=min(6,len(frames)); columns=2
    sheet=Image.new('RGB',(columns*300,((n+1)//2)*344),'#171a20')
    pen=ImageDraw.Draw(sheet)
    for j in range(n):
        frame=frames[round(j*(len(frames)-1)/(n-1))]
        x,y=j%columns*300,j//columns*344
        with Image.open(frame['path']) as im:
            im.thumbnail((300,320))
            sheet.paste(im,(x+(300-im.width)//2,y))
        pen.text((x+6,y+320),f"{j+1}   {frame['decoded_pts_seconds']:.3f} s",fill='white')
    dest=folder/f'temporal-{number:04}.jpg'
    sheet.save(dest,quality=92)
    with Image.open(frames[0]['path']) as a, Image.open(frames[-1]['path']) as b:
        markers=scale_markers(a,b)
    return {'status':'measured' if any(r['reference'] for r in rows) else 'inconclusive',
            'sheet':'shots/'+dest.name,'pairs':rows,
            'appearance_scale':{'pts':[frames[0]['decoded_pts_seconds'],frames[-1]['decoded_pts_seconds']],
                                'markers':markers,'note':'Match the indicated patch in both originals. The ratio is apparent image size, not physical depth or camera zoom.'},
            'axes':'Percent of frame size, right/down positive. Reference is matching outer image texture. Local is relative to it. Neither proves physical camera movement, depth or identity.'}
