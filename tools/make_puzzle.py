# -*- coding: utf-8 -*-
"""낱말 퍼즐 자동 배치 + 검사 스크립트.
사용법:  python3 tools/make_puzzle.py [낱말파일] [퍼즐파일] [번호]
 예)     python3 tools/make_puzzle.py tools/words.json crossword.html
         python3 tools/make_puzzle.py tools/words_christmas.json crossword2.html
 - 낱말 파일을 읽어 퍼즐판을 만들고, 검사한 뒤
 - 퍼즐 파일(html) 안의 퍼즐 데이터 부분을 새로 바꿔 넣습니다.
"""
import json, random, re, sys, os
from collections import deque

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SIZE = 15
TRIES = 15000

def load(path=None):
    with open(path or os.path.join(HERE, "words.json"), encoding="utf-8") as f:
        return json.load(f)

def can_place(grid, dirs, w, r, c, d, first):
    dr, dc = (0, 1) if d == "A" else (1, 0)
    n = len(w)
    er, ec = r + dr*(n-1), c + dc*(n-1)
    if r < 0 or c < 0 or er >= SIZE or ec >= SIZE: return False
    br, bc = r-dr, c-dc
    if 0 <= br < SIZE and 0 <= bc < SIZE and grid[br][bc]: return False
    ar, ac = er+dr, ec+dc
    if 0 <= ar < SIZE and 0 <= ac < SIZE and grid[ar][ac]: return False
    inter = 0
    for i, ch in enumerate(w):
        rr, cc = r+dr*i, c+dc*i
        g = grid[rr][cc]
        if g:
            if g != ch or d in dirs[rr][cc]: return False
            inter += 1
        else:
            # 새 글자: 옆(수직 방향) 칸이 비어 있어야 함
            for pr, pc in ((rr+dc, cc+dr), (rr-dc, cc-dr)):
                if 0 <= pr < SIZE and 0 <= pc < SIZE and grid[pr][pc]: return False
    if first: return True
    return 0 < inter < n

def put(grid, dirs, w, r, c, d):
    dr, dc = (0, 1) if d == "A" else (1, 0)
    for i, ch in enumerate(w):
        grid[r+dr*i][c+dc*i] = ch
        dirs[r+dr*i][c+dc*i].add(d)

def attempt(words, rng):
    order = words[:]
    rng.shuffle(order)
    # 다른 낱말과 겹치는 글자가 적은 낱말(끼워 넣기 어려운 낱말)을 먼저 놓음
    order.sort(key=lambda x: -len(x["s"]) + rng.random()*4 + x["_links"]*rng.random()*0.6)
    grid = [[None]*SIZE for _ in range(SIZE)]
    dirs = [[set() for _ in range(SIZE)] for _ in range(SIZE)]
    placed = []
    pending = order[:]
    # 첫 낱말은 다른 낱말과 이어질 수 있는 것으로 고름
    fi = next((i for i, w in enumerate(pending) if w["_links"] > 2), 0)
    first = pending.pop(fi)
    d0 = rng.choice("AD")
    if d0 == "A": r0, c0 = SIZE//2, (SIZE-len(first["s"]))//2
    else: r0, c0 = (SIZE-len(first["s"]))//2, SIZE//2
    put(grid, dirs, first["s"], r0, c0, d0)
    placed.append((first, r0, c0, d0))
    progress = True
    while progress and pending:
        progress = False
        for wd in pending[:]:
            w = wd["s"]
            cands = []
            for (pw, pr, pc, pd) in placed:
                pdr, pdc = (0, 1) if pd == "A" else (1, 0)
                for j, pch in enumerate(pw["s"]):
                    for i, ch in enumerate(w):
                        if ch != pch: continue
                        nd = "D" if pd == "A" else "A"
                        ndr, ndc = (0, 1) if nd == "A" else (1, 0)
                        rr, cc = pr+pdr*j - ndr*i, pc+pdc*j - ndc*i
                        if can_place(grid, dirs, w, rr, cc, nd, False):
                            cands.append((rr, cc, nd))
            if cands:
                rr, cc, nd = rng.choice(cands)
                put(grid, dirs, w, rr, cc, nd)
                placed.append((wd, rr, cc, nd))
                pending.remove(wd)
                progress = True
    return grid, placed, pending

def bbox(placed):
    cells = []
    for wd, r, c, d in placed:
        dr, dc = (0, 1) if d == "A" else (1, 0)
        for i in range(len(wd["s"])): cells.append((r+dr*i, c+dc*i))
    rs = [a for a, _ in cells]; cs = [b for _, b in cells]
    return min(rs), max(rs), min(cs), max(cs)

def verify(rows, cols, entries):
    """생성 결과 검사: 글자 충돌, 의도치 않은 붙음, 연결 여부"""
    errs = []
    g = [[None]*cols for _ in range(rows)]
    for e in entries:
        dr, dc = (0, 1) if e["dir"] == "A" else (1, 0)
        for i, ch in enumerate(e["syl"]):
            r, c = e["row"]+dr*i, e["col"]+dc*i
            if not (0 <= r < rows and 0 <= c < cols):
                errs.append(f"판 밖: {e['answer']}"); continue
            if g[r][c] and g[r][c] != ch:
                errs.append(f"글자 충돌: {e['answer']} ({r},{c}) {g[r][c]}≠{ch}")
            g[r][c] = ch
    # 가로/세로로 2칸 이상 이어진 글자 묶음은 모두 '넣은 낱말'과 정확히 같아야 함
    want = {(e["dir"], e["row"], e["col"], len(e["syl"])) for e in entries}
    found = set()
    for r in range(rows):
        c = 0
        while c < cols:
            if g[r][c]:
                s = c
                while c < cols and g[r][c]: c += 1
                if c - s >= 2: found.add(("A", r, s, c-s))
            else: c += 1
    for c in range(cols):
        r = 0
        while r < rows:
            if g[r][c]:
                s = r
                while r < rows and g[r][c]: r += 1
                if r - s >= 2: found.add(("D", s, c, r-s))
            else: r += 1
    for x in found - want: errs.append(f"의도하지 않은 글자 붙음: {x}")
    for x in want - found: errs.append(f"낱말이 다른 글자와 붙어 길어짐: {x}")
    # 연결 검사
    cells = [(r, c) for r in range(rows) for c in range(cols) if g[r][c]]
    seen = {cells[0]}; q = deque([cells[0]])
    while q:
        r, c = q.popleft()
        for nr, nc in ((r+1, c), (r-1, c), (r, c+1), (r, c-1)):
            if (nr, nc) not in seen and 0 <= nr < rows and 0 <= nc < cols and g[nr][nc]:
                seen.add((nr, nc)); q.append((nr, nc))
    if len(seen) != len(cells): errs.append("모든 낱말이 하나로 이어져 있지 않음")
    return errs, g

def main():
    args = sys.argv[1:]
    words_path = args[0] if len(args) > 0 else None
    html_path = args[1] if len(args) > 1 else os.path.join(ROOT, "crossword.html")
    data = load(words_path)
    words = [dict(w, s=list(w["answer"].replace(" ", ""))) for w in data]
    for w in words:
        w["_links"] = sum(1 for o in words if o is not w for ch in w["s"] if ch in o["s"])
    seed = int(args[2]) if len(args) > 2 else 2026
    rng = random.Random(seed)
    best = None
    for _ in range(TRIES):
        grid, placed, pending = attempt(words, rng)
        r0, r1, c0, c1 = bbox(placed)
        h, w = r1-r0+1, c1-c0+1
        score = len(placed)*10000 - max(h, w)*100 - h*w + sum(1 for wd in placed if wd[0].get("must"))*100000
        if best is None or score > best[0]:
            best = (score, placed, pending, (r0, r1, c0, c1))
    _, placed, pending, (r0, r1, c0, c1) = best
    rows, cols = r1-r0+1, c1-c0+1
    entries = [dict(answer=wd["answer"], syl=wd["s"], clue=wd["clue"], src=wd.get("src", ""), dir=d, row=r-r0, col=c-c0)
               for wd, r, c, d in placed]
    # 번호 매기기 (위→아래, 왼→오른)
    starts = sorted({(e["row"], e["col"]) for e in entries})
    num = {p: i+1 for i, p in enumerate(starts)}
    for e in entries: e["num"] = num[(e["row"], e["col"])]
    entries.sort(key=lambda e: (e["dir"], e["num"]))
    errs, g = verify(rows, cols, entries)
    print(f"판 크기: {rows}행 × {cols}열, 넣은 낱말 {len(entries)}개")
    for r in range(rows):
        print(" ".join(g[r][c] if g[r][c] else "··" for c in range(cols)))
    if pending: print("못 넣은 낱말:", ", ".join(w["answer"] for w in pending))
    if errs:
        print("검사 실패!"); [print(" -", e) for e in errs]; sys.exit(1)
    print("검사 통과: 글자 충돌 없음 / 의도치 않은 붙음 없음 / 모두 하나로 이어짐")
    out = dict(rows=rows, cols=cols, entries=[{k: e[k] for k in ("num", "dir", "row", "col", "answer", "clue", "src")} for e in entries],
               notPlaced=[w["answer"] for w in pending])
    if os.path.exists(html_path):
        html = open(html_path, encoding="utf-8").read()
        js = "/*PUZZLE_START*/" + json.dumps(out, ensure_ascii=False, indent=1) + "/*PUZZLE_END*/"
        html2 = re.sub(r"/\*PUZZLE_START\*/.*?/\*PUZZLE_END\*/", lambda m: js, html, flags=re.S)
        open(html_path, "w", encoding="utf-8").write(html2)
        print("crossword.html 에 퍼즐을 넣었습니다.")

if __name__ == "__main__":
    main()
