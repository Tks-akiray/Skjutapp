import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ZoomCanvas } from '../components/ZoomCanvas';
import { useBitmap } from '../components/useBitmap';
import { StatsPanel } from '../components/StatsPanel';
import { getTarget, type RingTarget } from '../targets/definitions';
import { ringRadii } from '../analysis/scoring';
import { add, mmToPx, pxToMm, type Point } from '../analysis/geometry';
import {
  aimFromPx,
  analyzeGroups,
  carryGroups,
  groupColor,
  groupIdOf,
  nextGroupName,
  removeGroup,
  summarize,
} from '../analysis/groups';
import { detectShots } from '../detect';
import { encodeJpeg } from '../imageUtils';
import { saveSession } from '../storage/db';
import { newId, type Calibration, type Settings, type Shot, type ShotGroup, type StoredSession, type Work } from '../model';

interface Props {
  initial: Work;
  settings: Settings;
  onSettings: (s: Settings) => void;
  onNew: () => void;
}

/** shots: add / select / move. aim: tap sets the point of aim. assign: tap moves a hole to the active group. */
type Mode = 'shots' | 'aim' | 'assign';

/** What one undo step restores. */
interface Snapshot {
  shots: Shot[];
  groups: ShotGroup[];
  calib: Calibration;
}

const COLORS = {
  selected: '#ff3b6b',
  rings: 'rgba(32, 196, 244, 0.55)',
};

export function AnalyzeScreen({ initial, settings, onSettings, onNew }: Props) {
  const [work, setWork] = useState<Work>(initial);
  const [history, setHistory] = useState<Snapshot[]>([]);
  const [activeId, setActiveId] = useState<string>(initial.groups[0].id);
  const [selected, setSelected] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>('shots');
  const [busy, setBusy] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(initial.sessionId ? initial.createdAt : null);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const target = getTarget(work.targetId);
  const { calib, caliberMm } = work;
  const bitmap = useBitmap(calib.image);
  const { groups } = work;
  const active = groups.find((g) => g.id === activeId) ?? groups[0];
  const multi = groups.length > 1;
  // Statistics and score per shot group; the panel shows the active one.
  const analyses = useMemo(() => analyzeGroups(groups, work.shots, target, caliberMm), [groups, work.shots, target, caliberMm]);
  const current = analyses.find((a) => a.group.id === active.id) ?? analyses[0];
  // Per shot: which group (by position) and its number within that group.
  const shotInfo = useMemo(() => {
    const info = new Map<string, { group: number; n: number }>();
    for (const a of analyses) a.shots.forEach((s, i) => info.set(s.id, { group: a.index, n: i + 1 }));
    return info;
  }, [analyses]);

  const update = useCallback(
    (patch: Partial<Work>, recordUndo = true) => {
      if (recordUndo && (patch.shots || patch.groups || patch.calib)) {
        setHistory((h) => [...h.slice(-49), { shots: work.shots, groups: work.groups, calib: work.calib }]);
      }
      setWork((w) => ({ ...w, ...patch }));
      setDirty(true);
    },
    [work.shots, work.groups, work.calib],
  );

  const setShots = useCallback((shots: Shot[], recordUndo = true) => update({ shots }, recordUndo), [update]);

  const undo = useCallback(() => {
    if (!history.length) return;
    const prev = history[history.length - 1];
    setHistory(history.slice(0, -1));
    // Renaming is not an undo step, so groups keep the name they have now.
    setWork((w) => ({
      ...w,
      ...prev,
      groups: prev.groups.map((g) => ({ ...g, name: w.groups.find((c) => c.id === g.id)?.name ?? g.name })),
    }));
    setSelected(null);
    setDirty(true);
  }, [history]);

  const addGroup = useCallback(() => {
    // A new group starts with the active group's point of aim; holes are then tapped into it.
    const g: ShotGroup = { id: newId(), name: nextGroupName(groups), aim: active.aim };
    update({ groups: [...groups, g] });
    setActiveId(g.id);
    setSelected(null);
    setMode('assign');
  }, [groups, active, update]);

  const deleteGroup = useCallback(() => {
    if (groups.length < 2) return;
    const next = removeGroup(groups, work.shots, active.id);
    update(next);
    setActiveId(next.groups[0].id);
    setMode('shots');
  }, [groups, work.shots, active, update]);

  const renameGroup = useCallback(
    (name: string) => update({ groups: groups.map((g) => (g.id === active.id ? { ...g, name } : g)) }, false),
    [groups, active, update],
  );

  const deleteSelected = useCallback(() => {
    if (!selected) return;
    setShots(work.shots.filter((s) => s.id !== selected));
    setSelected(null);
  }, [selected, work.shots, setShots]);

  // Keyboard: Delete removes the selected shot, Ctrl/Cmd+Z undoes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input, textarea, select')) return;
      if (e.key === 'Delete' || e.key === 'Backspace') deleteSelected();
      else if ((e.ctrlKey || e.metaKey) && e.key === 'z') {
        e.preventDefault();
        undo();
      } else if (e.key === 'Escape') setSelected(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [deleteSelected, undo]);

  const calPx = caliberMm * calib.pxPerMm;
  const shotPx = useCallback((s: Point) => mmToPx(s, calib.aimPx, calib.pxPerMm), [calib]);

  const hitTest = useCallback(
    (p: Point, scale: number) => {
      if (mode === 'aim') return null;
      const r = Math.max(calPx / 2, 14 / scale);
      let best = -1;
      let bestD = Infinity;
      work.shots.forEach((s, i) => {
        const q = shotPx(s);
        const d = Math.hypot(q.x - p.x, q.y - p.y);
        if (d < r && d < bestD) {
          bestD = d;
          best = i;
        }
      });
      return best >= 0 ? best : null;
    },
    [mode, calPx, work.shots, shotPx],
  );

  const onTap = useCallback(
    (p: Point, hit: number | null) => {
      if (mode === 'aim') {
        if (target.kind === 'ring') {
          // Ring targets have one center for every group. Moving it shifts every shot's
          // coordinates (shots stay put on the image).
          const oldAim = calib.aimPx;
          const shots = work.shots.map((s) => {
            const px = mmToPx(s, oldAim, calib.pxPerMm);
            return { ...s, ...pxToMm(px, p, calib.pxPerMm) };
          });
          update({ calib: { ...calib, aimPx: p }, shots });
        } else {
          // Elsewhere each group has its own point of aim.
          const aim = aimFromPx(p, calib.aimPx, calib.pxPerMm);
          update({ groups: groups.map((g) => (g.id === active.id ? { ...g, aim } : g)) });
        }
        setMode('shots');
        return;
      }
      if (mode === 'assign') {
        // Tapping a hole moves it to the active group. Empty paper does nothing here, so a
        // near miss doesn't add a shot.
        if (hit !== null && groupIdOf(work.shots[hit], groups) !== active.id) {
          const id = work.shots[hit].id;
          setShots(work.shots.map((s) => (s.id === id ? { ...s, groupId: active.id } : s)));
        }
        return;
      }
      if (hit !== null) {
        const id = work.shots[hit].id;
        setSelected((cur) => (cur === id ? null : id));
        return;
      }
      if (selected) {
        setSelected(null);
        return;
      }
      setShots([...work.shots, { id: newId(), ...pxToMm(p, calib.aimPx, calib.pxPerMm), auto: false, groupId: active.id }]);
    },
    [mode, target, calib, work.shots, groups, active, selected, update, setShots],
  );

  // Offset between the pointer and the shot center when a drag starts, so the shot doesn't jump.
  const dragOffset = useRef<Point>({ x: 0, y: 0 });
  const onDrag = useCallback(
    (i: number, p: Point, phase: 'start' | 'move' | 'end') => {
      const shot = work.shots[i];
      if (!shot) return;
      if (phase === 'start') {
        const c = mmToPx(shot, calib.aimPx, calib.pxPerMm);
        dragOffset.current = { x: c.x - p.x, y: c.y - p.y };
        setSelected(shot.id);
      }
      const dest = { x: p.x + dragOffset.current.x, y: p.y + dragOffset.current.y };
      const mm = pxToMm(dest, calib.aimPx, calib.pxPerMm);
      const moved = work.shots.map((s, j) => (j === i ? { ...s, ...mm, uncertain: false } : s));
      // One undo step per drag: record only at the start.
      setShots(moved, phase === 'start');
    },
    [work.shots, calib, setShots],
  );

  const draw = useCallback(
    (ctx: CanvasRenderingContext2D, { scale }: { scale: number }) => {
      const lw = 1.5 / scale;
      const aim = calib.aimPx;

      if (target.kind === 'ring') {
        ctx.strokeStyle = COLORS.rings;
        ctx.lineWidth = lw;
        for (const { r } of ringRadii(target as RingTarget)) {
          ctx.beginPath();
          ctx.arc(aim.x, aim.y, r * calib.pxPerMm, 0, Math.PI * 2);
          ctx.stroke();
        }
      }

      // Points of aim: the target center on ring targets, one per group elsewhere.
      const cross = (at: Point, size: number, color: string) => {
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 3 / scale;
        ctx.beginPath();
        ctx.moveTo(at.x - size, at.y);
        ctx.lineTo(at.x + size, at.y);
        ctx.moveTo(at.x, at.y - size);
        ctx.lineTo(at.x, at.y + size);
        ctx.stroke();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5 / scale;
        ctx.stroke();
      };
      if (target.kind === 'ring' || !multi) {
        cross(shotPx(active.aim), 14 / scale, COLORS.selected);
      } else {
        for (const a of analyses) {
          if (a.group.id !== active.id) cross(shotPx(a.group.aim), 10 / scale, groupColor(a.index));
        }
        cross(shotPx(active.aim), 14 / scale, groupColor(current.index));
      }

      // Per group: mean radius circle, extreme spread and center.
      for (const a of analyses) {
        if (a.stats.count < 2) continue;
        const c = shotPx(add(a.stats.center, a.group.aim));
        ctx.globalAlpha = a.group.id === active.id ? 1 : 0.6;
        ctx.setLineDash([6 / scale, 4 / scale]);
        ctx.strokeStyle = groupColor(a.index);
        ctx.lineWidth = lw;
        ctx.beginPath();
        ctx.arc(c.x, c.y, a.stats.meanRadius * calib.pxPerMm, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
        if (a.stats.extremeSpreadPair) {
          const [i, j] = a.stats.extremeSpreadPair;
          const p = shotPx(a.shots[i]);
          const q = shotPx(a.shots[j]);
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(q.x, q.y);
          ctx.stroke();
        }
        const g = 9 / scale;
        ctx.lineWidth = 2.5 / scale;
        ctx.beginPath();
        ctx.moveTo(c.x - g, c.y - g);
        ctx.lineTo(c.x + g, c.y + g);
        ctx.moveTo(c.x + g, c.y - g);
        ctx.lineTo(c.x - g, c.y + g);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      // Shots: colored by group, numbered within their group, dashed if "to check".
      const r = Math.max(calPx / 2, 7 / scale);
      ctx.font = `600 ${12 / scale}px system-ui, sans-serif`;
      for (const s of work.shots) {
        const p = shotPx(s);
        const info = shotInfo.get(s.id);
        const color = s.id === selected ? COLORS.selected : groupColor(info?.group ?? 0);
        ctx.lineWidth = (s.id === selected ? 3 : 2) / scale;
        ctx.strokeStyle = 'rgba(0,0,0,0.6)';
        ctx.beginPath();
        ctx.arc(p.x, p.y, r + 1 / scale, 0, Math.PI * 2);
        ctx.stroke();
        ctx.strokeStyle = color;
        if (s.uncertain) ctx.setLineDash([4 / scale, 3 / scale]);
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 1.8 / scale, 0, Math.PI * 2);
        ctx.fill();
        const label = String(info?.n ?? '');
        const tx = p.x + r + 3 / scale;
        const ty = p.y - r * 0.6;
        ctx.lineWidth = 3 / scale;
        ctx.strokeStyle = 'rgba(0,0,0,0.75)';
        ctx.strokeText(label, tx, ty);
        ctx.fillText(label, tx, ty);
      }
    },
    [calib, target, analyses, current, active, multi, shotInfo, work.shots, selected, calPx, shotPx],
  );

  const redetect = async () => {
    setError(null);
    setBusy('Finding bullet holes…');
    try {
      const found = await detectShots(calib, target, caliberMm, settings.sensitivity);
      // Keep shots added by hand; replace the auto-detected ones. A hole found again stays
      // in its group; new ones go to the active group.
      setShots([...work.shots.filter((s) => !s.auto), ...carryGroups(found, work.shots, groups, caliberMm, active.id)]);
      setSelected(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    setError(null);
    setBusy('Saving…');
    try {
      const [image, thumb] = await Promise.all([encodeJpeg(calib.image, Infinity, 0.88), encodeJpeg(calib.image, 320, 0.8)]);
      const id = work.sessionId ?? newId();
      const now = Date.now();
      const summaries = analyses.map(summarize);
      const { groupId: _groupId, name: _name, ...firstSummary } = summaries[0];
      const session: StoredSession = {
        id,
        createdAt: work.createdAt,
        updatedAt: now,
        targetId: work.targetId,
        distanceM: work.distanceM,
        caliberMm: work.caliberMm,
        notes: work.notes,
        shots: work.shots,
        pxPerMm: calib.pxPerMm,
        aimPx: calib.aimPx,
        image,
        thumb,
        summary: firstSummary,
        groups,
        groupSummaries: summaries,
      };
      await saveSession(session);
      setWork((w) => ({ ...w, sessionId: id }));
      setSavedAt(now);
      setDirty(false);
    } catch (e) {
      setError(`Could not save: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const uncertainCount = work.shots.filter((s) => s.uncertain).length;

  return (
    <div className="workspace">
      <div className="canvas-area">
        <ZoomCanvas
          image={bitmap}
          draw={draw}
          hitTest={hitTest}
          onTap={onTap}
          onDrag={mode === 'shots' ? onDrag : undefined}
          redrawKey={draw}
          className={mode !== 'shots' ? 'crosshair' : undefined}
        />
        {/* Short labels, and only what applies to the current mode: on a phone a second row would cover the picture. */}
        <div className="canvas-toolbar">
          <button type="button" onClick={undo} disabled={!history.length} title="Undo (Ctrl+Z)">
            Undo
          </button>
          {mode !== 'assign' && (
            <>
              <button type="button" onClick={deleteSelected} disabled={!selected} title="Delete selected shot (Del)">
                Delete
              </button>
              <button
                type="button"
                className={mode === 'aim' ? 'active' : ''}
                onClick={() => setMode((m) => (m === 'aim' ? 'shots' : 'aim'))}
                title={
                  target.kind === 'ring' || !multi
                    ? 'Tap the image to set the point of aim'
                    : `Tap the image to set the point of aim of ${active.name}`
                }
              >
                {mode === 'aim' ? 'Tap aim point…' : 'Aim point'}
              </button>
            </>
          )}
          {multi && mode !== 'aim' && (
            <button
              type="button"
              className={mode === 'assign' ? 'active' : ''}
              onClick={() => {
                setSelected(null);
                setMode((m) => (m === 'assign' ? 'shots' : 'assign'));
              }}
              title="Tap holes to move them to the active group"
            >
              {mode === 'assign' ? `Tap holes for ${active.name || 'the group'} · Done` : 'Assign'}
            </button>
          )}
        </div>
        <div className="canvas-groups" role="group" aria-label="Active shot group">
          {analyses.map((a) => (
            <button
              key={a.group.id}
              type="button"
              className={a.group.id === active.id ? 'group-chip active' : 'group-chip'}
              aria-pressed={a.group.id === active.id}
              onClick={() => setActiveId(a.group.id)}
            >
              <span className="swatch" style={{ background: groupColor(a.index) }} />
              {a.group.name} · {a.stats.count}
            </button>
          ))}
          <button type="button" className="group-chip" onClick={addGroup} title="Add a shot group">
            + Group
          </button>
        </div>
      </div>

      <aside className="panel">
        <div className="panel-head">
          <h2>{target.name}</h2>
          <p className="sub">
            {work.distanceM} m · Ø{work.caliberMm} mm · {new Date(work.createdAt).toLocaleDateString()}
          </p>
        </div>

        <p className="hint small">
          Tap to add a shot, tap a shot to select it, drag to move. Pinch or scroll to zoom.
          {uncertainCount > 0 && (
            <>
              {' '}
              <span className="badge uncertain">{uncertainCount} to check</span> (dashed) may be overlapping holes.
            </>
          )}
        </p>
        {target.kind !== 'ring' && (
          <p className="hint small">
            The aim point (cross) starts at the center of {target.kind === 'grid' ? 'the marked rectangle' : 'the photo'} —
            use <strong>Aim point</strong> to move it to where you aimed{multi ? ` with ${active.name}` : ''}.
          </p>
        )}

        <section className="groups">
          <div className="groups-head">
            <h3>Shot groups</h3>
            <button type="button" onClick={addGroup}>
              + Add group
            </button>
          </div>
          <ul className="group-list">
            {analyses.map((a) => (
              <li key={a.group.id}>
                <button
                  type="button"
                  className={a.group.id === active.id ? 'group-row active' : 'group-row'}
                  aria-pressed={a.group.id === active.id}
                  onClick={() => setActiveId(a.group.id)}
                >
                  <span className="swatch" style={{ background: groupColor(a.index) }} />
                  <span className="group-name">{a.group.name || 'Unnamed'}</span>
                  <span className="group-meta">
                    {a.stats.count} shot{a.stats.count === 1 ? '' : 's'}
                    {a.stats.count >= 2 && ` · ${a.stats.extremeSpread.toFixed(1)} mm`}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <div className="group-edit">
            <label>
              Name
              <input type="text" value={active.name} maxLength={40} onChange={(e) => renameGroup(e.target.value)} />
            </label>
            <button type="button" onClick={deleteGroup} disabled={!multi} title="Its shots move to the first remaining group">
              Delete group
            </button>
          </div>
          <p className="hint small">
            {multi ? (
              <>
                New shots go to the active group. To move existing holes, press <strong>Assign</strong> and tap them.
                {target.kind !== 'ring' && ' Each group has its own aim point.'}
              </>
            ) : (
              'Several groups on one picture? Add a group, then tap the holes that belong to it.'
            )}
          </p>
        </section>
        {target.kind === 'ring' && calib.refined === false && (
          <p className="warn small">Perspective could not be refined from the ring lines; scores near a ring edge may be off.</p>
        )}

        <StatsPanel
          title={multi ? active.name || 'Unnamed' : undefined}
          color={multi ? groupColor(current.index) : undefined}
          stats={current.stats}
          score={current.score}
          distanceM={work.distanceM}
          settings={settings}
          onSettings={onSettings}
        />

        <details className="detect-box">
          <summary>Detection</summary>
          <label className="slider">
            Sensitivity
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={settings.sensitivity}
              onChange={(e) => onSettings({ ...settings, sensitivity: parseFloat(e.target.value) })}
            />
          </label>
          <div className="button-row">
            <button type="button" onClick={redetect} disabled={!!busy}>
              Re-detect holes
            </button>
            <button type="button" onClick={() => setShots(work.shots.filter((s) => !s.auto))} disabled={!work.shots.some((s) => s.auto)}>
              Remove auto shots
            </button>
          </div>
          <p className="hint small">Re-detect keeps shots you added by hand.</p>
        </details>

        <label className="notes">
          Notes
          <textarea
            rows={2}
            value={work.notes}
            placeholder="Ammo, conditions, position…"
            onChange={(e) => update({ notes: e.target.value }, false)}
          />
        </label>

        <div className="button-row end">
          <button type="button" onClick={onNew}>
            New picture
          </button>
          <button type="button" className="primary" onClick={save} disabled={!!busy || (!dirty && !!savedAt)}>
            {savedAt && !dirty ? 'Saved ✓' : work.sessionId ? 'Save changes' : 'Save session'}
          </button>
        </div>
        {busy && <p className="status">{busy}</p>}
        {error && <p className="error">{error}</p>}
      </aside>
    </div>
  );
}
