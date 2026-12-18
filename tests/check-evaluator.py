"""Simulate incomplete, shuffled, duplicated and permanently missing judge records."""
import sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import evaluate_review as e

comments=[{'message':str(i)} for i in range(20)]
requests=[]
def reply(group):
    requests.append([int(r['comment']['message']) for r in group])
    result=[]
    for r in reversed(group):
        i=int(r['comment']['message'])
        if i==9 and len(group)>1:
            continue
        category='match' if i in (0,15) else 'false_positive'
        result.append(dict(ref=r['ref'],category=category,reason=str(i),
                           ground_truth_ids=['INPUT-1'] if category=='match' else []))
    return dict(assessments=result)
def save(*args): pass
verdict=e.assess_batches(comments,reply,save)
assert len(requests)==5 and requests[2]==[9]
assert [r['reason'] for r in verdict['assessments']]==[str(i) for i in range(20)]
res=e.calculate({'comments':comments},verdict)
assert (res['tp'],res['duplicates'],res['fp'],res['fn'])==(1,1,18,9)
print('PASS: omitted #10 recovered, shuffled order fixed, duplicates across batches counted once.')
for mock in (lambda g:{'assessments':[]}, lambda g:{'assessments':reply(g)['assessments']*2},
             lambda g:{'assessments':[dict(ref='unknown')]},lambda g:None):
    try: e.assess_batches(comments,mock,save)
    except ValueError as ex: assert 'missing comment_index' in str(ex)
    else: raise AssertionError('Incomplete verdict accepted')
print('PASS: incomplete or invalid answers cannot produce a score.')
