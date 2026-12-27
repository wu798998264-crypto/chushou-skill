"""Build per-shot evidence from decoded frames and independent, full-rate cut candidates."""
import bisect
import os
import re
import subprocess
import tempfile
import sys
from statistics import median
from pathlib import Path

import inspect_video
from shot_frame_sequence import sequence, review_batches, FRAME_REVIEW, BOUNDARY_REVIEW
try:
    from PIL import Image, ImageDraw, ImageChops, ImageStat
except ImportError:
    Image = None


def motion_detail(frames, folder, number):
    """Locate a changing region, keeping whole-frame context for camera motion."""
    if len(frames)<2:
        return None
    keep=min(len(frames),32)
    sampled=[frames[round(i*(len(frames)-1)/(keep-1))] for i in range(keep)]
    previous=None
    best=None
    for index,frame in enumerate(sampled):
        with Image.open(frame['path']) as image:
            small=image.convert('L').resize((64,64),Image.Resampling.BILINEAR)
        if previous is not None:
            diff=ImageChops.difference(previous,small)
            overall=ImageStat.Stat(diff).mean[0]
            # Overlapping half-frame windows. Penalize global scene changes
            # and exclude the bottom strip occupied by captions in many clips.
            for y in (0,8,16,24):
                for x in (0,8,16,24,32):
                    region=(x,y,x+32,y+32)
                    local=ImageStat.Stat(diff.crop(region)).mean[0]
                    score=local-overall*.65
                    if best is None or score>best[0]:
                        best=(score,index,region,overall,local)
        previous=small
    score,index,region,overall,local=best
    if local<3:
        return None
    # Show lead-in and follow-through around the strongest sampled change.
    chosen=sorted(set([max(0,index-2),index-1,index,min(keep-1,index+1)]))
    with Image.open(sampled[index]['path']) as full:
        w,h=full.size
    box=tuple(round(v*(w if j%2==0 else h)/64) for j,v in enumerate(region))
    tw,th=280,380
    sheet=Image.new('RGB',(tw*len(chosen),th*2+24),'#171a20')
    draw=ImageDraw.Draw(sheet)
    pts=[]
    for col,key in enumerate(chosen):
        f=sampled[key]
        with Image.open(f['path']) as full:
            for row,img in enumerate((full.copy(),full.crop(box))):
                img.thumbnail((tw,th));sheet.paste(img,(col*tw+(tw-img.width)//2,row*th+(th-img.height)//2))
        pts.append(f['decoded_pts_seconds'])
        draw.text((col*tw+5,th*2+5),f"{pts[-1]:.3f} s",fill='white')
    target=folder/f'motion-detail-{number:04}.jpg'
    sheet.save(target,quality=92)
    return {'sheet':'shots/'+target.name,'pts':pts,'source_box':box,'local_change':round(local,2),
            'whole_frame_change':round(overall,2),'layout':'top: original context; bottom: same crop, same time. Pixel changes can include camera movement or text.'}


def windows_reader(folder):
    windows_root = Path(os.environ['SystemRoot'])
    framework = windows_root / 'Microsoft.NET/Framework64/v4.0.30319'
    metadata = windows_root / 'System32/WinMetadata'
    helper = Path(folder)/'FrameReader.exe'
    refs = [metadata/(name+'.winmd') for name in ('Windows.Media','Windows.Storage','Windows.Graphics','Windows.Globalization','Windows.Foundation')]
    refs += [framework/'System.Runtime.WindowsRuntime.dll', framework/'System.Drawing.dll']
    refs += sorted((windows_root/'Microsoft.NET/assembly/GAC_MSIL/System.Runtime').glob('*/System.Runtime.dll'))[-1:]
    compiler = inspect_video.run([str(framework/'csc.exe'),'/nologo','/utf8output','/out:'+str(helper),
                                 *['/r:'+str(f) for f in refs],str(Path(__file__).with_name('CaptionOcr.cs'))])
    if compiler.returncode:
        raise ValueError((compiler.stdout+compiler.stderr)[-700:])
    return str(helper)


def face_size_change(samples):
    if len(samples)<2 or any('face_boxes' not in s for s in (samples[0],samples[-1])):
        return None
    first,last=samples[0],samples[-1]
    a,b=first['face_boxes'],last['face_boxes']
    if a['pixels']!=b['pixels'] or not a['xywh'] or len(a['xywh'])!=len(b['xywh']):
        return None
    widths=[median(box[2] for box in frame['xywh']) for frame in (a,b)]
    return {'pts':[first['pts'],last['pts']],'endpoint_counts':[len(a['xywh']),len(b['xywh'])],
            'median_width_px':widths,'width_ratio':round(widths[1]/widths[0],3),
            'note':'Visible box width at each endpoint. Equal counts do not establish identity. Compare background scale, pose and occlusion in the originals.'}


def face_evidence(shots, frames, out):
    if os.name != 'nt':
        return {'status':'unavailable','reason':'Windows FaceDetector requires Windows'}
    frame_paths = {Path(f['path']).name:Path(f['path']).resolve() for f in frames}
    rows = [(i,s) for i,shot in enumerate(shots[:32],1) for s in shot['samples']]
    if not rows:
        return {'status':'no_samples'}
    try:
        with tempfile.TemporaryDirectory(prefix='faces-',dir=out) as folder:
            manifest = Path(folder)/'frames.tsv'
            manifest.write_text(''.join(f"{i:04}\t{s['pts']}\t{frame_paths[s['frame']]}\n" for i,s in rows),encoding='utf-8')
            run = subprocess.run([windows_reader(folder),'--faces',str(manifest.resolve()),str((out/'shots').resolve())],
                                 capture_output=True,encoding='utf-8',errors='replace',timeout=120,
                                 creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
            if run.returncode:
                raise ValueError(run.stderr.strip()[:400])
            observations = run.stdout.lstrip('\ufeff').splitlines()
            if len(observations) != len(rows):
                raise ValueError('Incomplete frame list')
            for (i,sample),line in zip(rows,observations):
                number,pts,w,h,boxes = line.split('\t')
                if int(number)!=i or float(pts)!=sample['pts']:
                    raise ValueError('Frame identity mismatch')
                sample['face_boxes'] = {'pixels':[int(w),int(h)],'xywh':[[int(n) for n in b.split(',')] for b in boxes.split(';') if b]}
                shots[i-1]['face_sheet'] = 'shots/faces-'+number+'.jpg'
            for shot in shots[:32]:
                change=face_size_change(shot['samples'])
                if change:
                    shot['face_size_change']=change
            counts=[{'pts':s['pts'],'count':len(s['face_boxes']['xywh'])} for _,s in rows]
            return {'status':'complete','engine':'Windows.Media.FaceAnalysis.FaceDetector','frames':len(rows),'counts_by_pts':counts,
                    'note':'Per-frame face candidates only. Empty boxes do not rule out people. Check the originals for action, identity and occlusion.'}
    except (OSError,ValueError,subprocess.TimeoutExpired) as error:
        return {'status':'unavailable','reason':str(error)[:700]}


def caption_evidence(frames, windows, out):
    if Image is None:
        return {'status':'unavailable','reason':'Pillow unavailable'}
    if os.name != 'nt':
        return {'status':'unavailable','reason':'Windows OCR requires Windows'}
    step = max(0.30, sum(end-start for start,end in windows)/96)
    names, last = {}, -100
    try:
        with tempfile.TemporaryDirectory(prefix='caption-',dir=out) as folder:
            for frame in frames:
                pts = frame['decoded_pts_seconds']
                if pts-last < step-0.00001 or not any(a<=pts<b for a,b in windows):
                    continue
                last = pts
                name = f'{len(names):04}.png'
                with Image.open(frame['path']) as image:
                    width,height=image.size
                    crop=image.crop((0,int(height*.45),width,max(int(height*.88),int(height*.45)+1)))
                    scale=min(2.5,1600/crop.width,1200/crop.height)
                    crop.resize((max(1,round(crop.width*scale)),max(1,round(crop.height*scale))),Image.Resampling.LANCZOS).save(Path(folder)/name)
                    # A second pass isolates light overlaid glyphs on busy backgrounds.
                    red,green,blue=crop.convert('RGB').split()
                    light=ImageChops.darker(red,ImageChops.darker(green,blue))
                    mono=light.point(lambda value: 0 if value>206 else 255)
                    scale=min(3,1600/crop.width,1200/crop.height)
                    mono.resize((max(1,round(mono.width*scale)),max(1,round(mono.height*scale))),Image.Resampling.LANCZOS).save(Path(folder)/('light-'+name))
                names[name]=pts
            result=subprocess.run([windows_reader(folder),str(Path(folder).resolve())],
                                  capture_output=True,encoding='utf-8',errors='replace',timeout=120,
                                  creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
            if result.returncode:
                return {'status':'unavailable','reason':result.stderr.strip()[:400]}
            language,*rows=result.stdout.lstrip('\ufeff').splitlines()
            observations={}
            for row in rows:
                name,line=row.split('\t',1)
                observations.setdefault(name,[]).append(line)
            return {'status':'complete','language':language,'method':'Windows OCR, lower 45–88%, original color and high-contrast light lettering',
                    'interval_seconds':step,'sample_count':len(names),'observations':[
                        {'pts':pts,'lines':observations.get(name,[]),'light_lettering':observations.get('light-'+name,[])}
                        for name,pts in names.items() if name in observations or 'light-'+name in observations]}
    except (OSError,ValueError,subprocess.TimeoutExpired) as error:
        return {'status':'unavailable','reason':str(error)[:400]}


def shot_evidence(previous, frames, ranges, out, *, faces=False):
    windows = []
    for r in sorted(ranges, key=lambda item: item['start_seconds']):
        start, end = r['start_seconds'], r['end_seconds']
        if windows and start <= windows[-1][1]:
            windows[-1][1] = max(windows[-1][1], end)
        else:
            windows.append([start, end])
    probe = inspect_video.run([
        previous['tools']['ffmpeg'], '-nostdin', '-hide_banner', '-loglevel', 'info',
        '-protocol_whitelist', 'file,pipe', '-t', str(windows[-1][1]),
        '-i', getattr(inspect_video,'media_path',str)(previous['source']), '-map',
        '0:' + str(previous['metadata']['video_stream_index']), '-an',
        '-vf', "select='gt(scene,0.18)',showinfo", '-f', 'null', '-'])
    if probe.returncode:
        return {'status': 'failed', 'reason': probe.stderr[-1200:]}
    detected = sorted(set(float(t) for t in re.findall(r'showinfo[^\]]*\].*?\bn:\s*\d+.*?\bpts_time:\s*([-\d.eE+]+)', probe.stderr)))
    cuts = []
    frame_time = 1/(previous['metadata'].get('fps') or 30)
    for t in detected:
        if not cuts or t-cuts[-1] > frame_time*1.5:
            cuts.append(t)
    times = [f['decoded_pts_seconds'] for f in frames]
    shots = []
    directory = out / 'shots'
    directory.mkdir()
    for start, end in windows:
        edges = [start] + [t for t in cuts if start < t < end] + [end]
        for left, right in zip(edges, edges[1:]):
            subset = frames[bisect.bisect_left(times,left):bisect.bisect_left(times,right)]
            shot = {'start_seconds': left, 'end_seconds_exclusive': right,
                    'start_kind': 'range_start' if left == start else 'candidate_cut',
                    'samples': [], 'sheet': None}
            shots.append(shot)
            if not subset:
                continue
            samples = sequence(subset)
            shot['samples'] = [{'pts': f['decoded_pts_seconds'], 'frame': Path(f['path']).name} for f in samples]
            shot['temporal_review_batches'] = [[{'pts': f['decoded_pts_seconds'], 'frame': Path(f['path']).name}
                                                for f in group] for group in review_batches(subset)]
            if len(shots) > 128 or Image is None:
                continue
            first = Image.open(samples[0]['path'])
            with first:
                first.thumbnail((430, 640))
                w, h = first.size
            sheet = Image.new('RGB', (w*len(samples), h+24), '#171a20')
            draw = ImageDraw.Draw(sheet)
            for i, f in enumerate(samples):
                with Image.open(f['path']) as img:
                    img.thumbnail((w,h))
                    sheet.paste(img, (i*w,0))
                draw.text((i*w+5,h+5), f"{f['decoded_pts_seconds']:.3f} s", fill='white')
            target = directory / f'shot-{len(shots):04}.jpg'
            sheet.save(target, quality=92)
            shot['sheet'] = 'shots/' + target.name
            shot['motion_detail'] = motion_detail(subset,directory,len(shots))
            from screen_motion import screen_motion
            shot['screen_motion'] = screen_motion(subset,directory,len(shots))
            if os.environ.get('CHUSHOU_HOST_MODE') == '1':
                print(f'SHENSI_INSPECT_DONE {len(shots)}',file=sys.stderr,flush=True)
    return {'status': 'complete', 'method': 'FFmpeg scene score > 0.18 on original frame rate',
            'windows': windows, 'shot_count': len(shots), 'shots': shots, 'individual_frame_review': FRAME_REVIEW,
            'boundary_review': BOUNDARY_REVIEW,
            'temporal_review': 'Samples are an overview. For complex motion, view temporal_review_batches in order; adjacent groups share one frame. Record actor/contact/direction changes per group, then reconcile the full action. A pose or viewing-angle change is not itself a cut; inspect intervening frames. One-frame groups use view_image. No interpolation or extra decoding is performed.',
            'raw_candidate_seconds':[t for t in detected if any(a<t<b for a,b in windows)],
            'face_detection':face_evidence(shots,frames,out) if faces else {'status':'not_requested'},'screen_text':caption_evidence(frames,windows,out),
            'note': 'A range start is not a cut. Verify candidates (including flashes) visually. Samples carry decoded PTS. Sheets capped at 128; frame identities retained beyond cap.'}
