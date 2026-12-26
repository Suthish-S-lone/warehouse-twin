import React, { useEffect, useMemo, useRef } from 'react';

const RANK_BANDS = [
  { max: 35, bg: '#ef4444', label: 'Top 35 (Fast)' },
  { max: 60, bg: '#f59e0b', label: '36–60 (Med)' },
  { max: 100, bg: '#10b981', label: '61–100 (Slow)' },
];

function getRankBg(rank) {
  if (rank <= 35) return RANK_BANDS[0].bg;
  if (rank <= 60) return RANK_BANDS[1].bg;
  return RANK_BANDS[2].bg;
}

/**
 * Layer 1 (Memoized Slot Grid):
 * Renders the 22x16 warehouse grid (Dock + 100 color-coded SKU rack slots)
 * and only re-renders on layout, selection, hover, or expanded-state changes.
 */
const MiniMapSlotGrid = React.memo(function MiniMapSlotGrid({
  gridW,
  gridH,
  dockCoord,
  slots,
  activeLayoutMap,
  selectedSlotId,
  hoveredSlotId,
  isExpanded,
  onSlotClick,
  onSlotHover,
}) {
  const slotByCoord = useMemo(() => {
    const map = new Map();
    for (const s of slots) {
      map.set(`${s.rackX},${s.rackY}`, s);
    }
    return map;
  }, [slots]);

  const cells = useMemo(() => {
    const list = [];
    for (let gy = 0; gy < gridH; gy++) {
      for (let gx = 0; gx < gridW; gx++) {
        list.push({ gx, gy, key: `${gx},${gy}` });
      }
    }
    return list;
  }, [gridW, gridH]);

  return (
    <div
      className="grid w-full h-full select-none"
      style={{
        gridTemplateColumns: `repeat(${gridW}, minmax(0, 1fr))`,
        gridTemplateRows: `repeat(${gridH}, minmax(0, 1fr))`,
      }}
      onMouseLeave={() => isExpanded && onSlotHover(null)}
    >
      {cells.map(({ gx, gy, key }) => {
        if (gx === dockCoord.x && gy === dockCoord.y) {
          return (
            <div
              key={key}
              className="flex items-center justify-center bg-sky-500/85 border border-sky-300/80 text-[7px] font-black text-slate-950 rounded-[2px]"
              title="Packing & Dispatch Dock"
            >
              {isExpanded ? 'DOCK' : ''}
            </div>
          );
        }

        const slot = slotByCoord.get(key);
        if (!slot) {
          return <div key={key} className="border-[0.5px] border-slate-800/35 bg-slate-900/35" />;
        }

        const prod = activeLayoutMap[slot.slotId];
        const rank = prod?.rank ?? 100;
        const isSelected = selectedSlotId === slot.slotId;
        const isHovered = hoveredSlotId === slot.slotId;
        const bgColor = isSelected ? '#22d3ee' : getRankBg(rank);

        if (!isExpanded) {
          return (
            <div
              key={key}
              className="rounded-[1.5px] border border-slate-950/60"
              style={{
                backgroundColor: bgColor,
                boxShadow: isSelected ? '0 0 6px #22d3ee' : undefined,
              }}
            />
          );
        }

        return (
          <button
            key={key}
            type="button"
            data-testid={`minimap-slot-${slot.slotId}`}
            aria-label={`Slot ${slot.slotId}, ${prod?.stock_code || 'Empty'}, Rank ${rank}`}
            aria-pressed={isSelected}
            onMouseEnter={() => onSlotHover(slot.slotId)}
            onFocus={() => onSlotHover(slot.slotId)}
            onClick={() => onSlotClick(slot.slotId)}
            className={`relative w-full h-full rounded-[2px] border transition-transform flex items-center justify-center text-[8px] font-bold text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white ${
              isSelected
                ? 'ring-2 ring-cyan-200 border-white scale-110 z-20 shadow-[0_0_10px_#22d3ee]'
                : isHovered
                ? 'ring-2 ring-white border-white scale-105 z-10'
                : 'border-slate-950/70 hover:brightness-110'
            }`}
            style={{ backgroundColor: bgColor }}
          >
            {prod ? rank : ''}
          </button>
        );
      })}
    </div>
  );
});

/**
 * Layer 2 (<canvas> Overlay):
 * Draws live snapshotted A* paths, worker dots, and the active worker's FPV/TPV view cone
 * at ~18 Hz (throttled rAF) with ResizeObserver HiDPI alignment and zero React re-renders.
 */
function MiniMapLiveCanvas({
  containerRef,
  gridW,
  gridH,
  fleetSize,
  activeWorkerId,
  viewMode,
  workerConfigs,
  fleetTripsRef,
  otherPickersRef,
  fpvStateRef,
  freelookRef,
  overlayHz = 18,
}) {
  const canvasRef = useRef(null);
  const metricsRef = useRef({ width: 0, height: 0, dpr: 1 });
  const latestPropsRef = useRef({ fleetSize, activeWorkerId, viewMode, overlayHz, workerConfigs });

  useEffect(() => {
    latestPropsRef.current = { fleetSize, activeWorkerId, viewMode, overlayHz, workerConfigs };
  }, [fleetSize, activeWorkerId, viewMode, overlayHz, workerConfigs]);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return undefined;

    const updateCanvasSize = () => {
      const rect = container.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.round(rect.width));
      const h = Math.max(1, Math.round(rect.height));
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      metricsRef.current = { width: w, height: h, dpr };
    };

    updateCanvasSize();
    const ro = new ResizeObserver(updateCanvasSize);
    ro.observe(container);

    let rafId = 0;
    let lastDrawMs = 0;

    const drawFrame = (nowMs) => {
      rafId = window.requestAnimationFrame(drawFrame);
      const {
        fleetSize: curFleet,
        activeWorkerId: curActiveId,
        viewMode: curViewMode,
        overlayHz: curHz,
        workerConfigs: curConfigs,
      } = latestPropsRef.current;

      const minInterval = 1000 / Math.max(5, Math.min(30, curHz || 18));
      if (nowMs - lastDrawMs < minInterval) return;
      lastDrawMs = nowMs;

      const { width, height, dpr } = metricsRef.current;
      if (width <= 1 || height <= 1) return;

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const cellW = width / gridW;
      const cellH = height / gridH;
      const toX = (gx) => (gx + 0.5) * cellW;
      const toY = (gy) => (gy + 0.5) * cellH;

      const trips = fleetTripsRef.current || {};
      const pickers = otherPickersRef.current || {};

      // 1. Draw each active worker's ACTUAL currently-followed A* path
      for (let i = 0; i < curFleet; i++) {
        const trip = trips[i];
        const wps = trip?.fullWaypoints;
        if (!wps || wps.length < 2) continue;

        const color = curConfigs[i]?.ribbonColor || '#10b981';
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(toX(wps[0].x), toY(wps[0].y));
        for (let k = 1; k < wps.length; k++) {
          ctx.lineTo(toX(wps[k].x), toY(wps[k].y));
        }
        ctx.strokeStyle = color;
        ctx.globalAlpha = i === curActiveId ? 0.85 : 0.48;
        ctx.lineWidth = i === curActiveId ? Math.max(2, cellW * 0.14) : Math.max(1.2, cellW * 0.09);
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.stroke();
        ctx.restore();
      }

      // 2. Draw Active Worker FPV/TPV View Cone
      const activePos = pickers[curActiveId];
      const fpv = fpvStateRef.current;
      const fl = freelookRef.current;
      if (activePos || fpv) {
        const gx = activePos?.gx ?? 10;
        const gy = activePos?.gy ?? 1;
        const cx = toX(gx);
        const cy = toY(gy);
        const yaw = (fpv?.yaw ?? activePos?.yaw ?? 0) + (fl?.yaw ?? 0);
        // World +Z maps to canvas +Y; world +X maps to canvas +X => forward (sin(yaw), cos(yaw))
        const canvasAngle = Math.atan2(Math.cos(yaw), Math.sin(yaw));
        const halfFov = ((curViewMode === 'FPV' ? 32.5 : 42) * Math.PI) / 180;
        const coneLen = Math.max(cellW, cellH) * (curViewMode === 'FPV' ? 3.2 : 2.6);

        ctx.save();
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.arc(cx, cy, coneLen, canvasAngle - halfFov, canvasAngle + halfFov);
        ctx.closePath();
        const grad = ctx.createRadialGradient(cx, cy, 1, cx, cy, coneLen);
        grad.addColorStop(0, curViewMode === 'FPV' ? 'rgba(56, 189, 248, 0.48)' : 'rgba(129, 140, 248, 0.42)');
        grad.addColorStop(1, 'rgba(56, 189, 248, 0.03)');
        ctx.fillStyle = grad;
        ctx.fill();
        ctx.restore();
      }

      // 3. Draw Live Worker Dots
      const dotRadius = Math.max(3.5, Math.min(cellW, cellH) * 0.34);
      for (let i = 0; i < curFleet; i++) {
        const p = pickers[i];
        if (!p) continue;
        const px = toX(p.gx);
        const py = toY(p.gy);
        const color = curConfigs[i]?.vestColor || '#10b981';
        const isActive = i === curActiveId;

        ctx.save();
        if (isActive) {
          ctx.beginPath();
          ctx.arc(px, py, dotRadius + 2.5, 0, Math.PI * 2);
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.6;
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(px, py, dotRadius, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        ctx.strokeStyle = '#020617';
        ctx.lineWidth = 1.4;
        ctx.stroke();

        if (width > 340) {
          ctx.fillStyle = '#020617';
          ctx.font = `700 ${Math.max(8, Math.round(dotRadius * 1.15))}px ui-monospace, monospace`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(String(i + 1), px, py + 0.5);
        }
        ctx.restore();
      }
    };

    rafId = window.requestAnimationFrame(drawFrame);
    return () => {
      window.cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [containerRef, gridW, gridH, fleetTripsRef, otherPickersRef, fpvStateRef, freelookRef]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="absolute inset-0 w-full h-full pointer-events-none z-30"
    />
  );
}

export function SlottingMiniMap({
  gridW,
  gridH,
  dockCoord,
  slots,
  activeLayoutMap,
  activeLayoutView,
  selectedSlotId,
  hoveredSlotId,
  isExpanded,
  onToggleExpand,
  onSlotClick,
  onSlotHover,
  onCancelSelection,
  fleetSize,
  activeWorkerId,
  viewMode,
  workerConfigs,
  fleetTripsRef,
  otherPickersRef,
  fpvStateRef,
  freelookRef,
  overlayHz = 18,
}) {
  const gridWrapperRef = useRef(null);

  const hoveredSlot = useMemo(
    () => (hoveredSlotId !== null ? slots.find((s) => s.slotId === hoveredSlotId) || null : null),
    [hoveredSlotId, slots]
  );
  const selectedSlot = useMemo(
    () => (selectedSlotId !== null ? slots.find((s) => s.slotId === selectedSlotId) || null : null),
    [selectedSlotId, slots]
  );

  const hoveredProd = hoveredSlot ? activeLayoutMap[hoveredSlot.slotId] : null;
  const selectedProd = selectedSlot ? activeLayoutMap[selectedSlot.slotId] : null;

  return (
    <div
      data-testid="slotting-minimap"
      className="absolute bottom-3 left-4 z-30 pointer-events-auto"
    >
      {isExpanded ? (
        <section
          role="dialog"
          aria-modal="false"
          aria-label="2D Warehouse Slotting Mini-Map"
          className="w-[min(704px,calc(100vw-2rem))] max-h-[calc(100vh-5.5rem)] bg-slate-900/95 backdrop-blur-md p-3.5 rounded-2xl border border-slate-700/80 shadow-2xl flex flex-col gap-2.5"
        >
          {/* Header */}
          <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-xs font-black tracking-wide text-white uppercase">
                🗺️ 2D Slotting Map
              </span>
              <span
                className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                  activeLayoutView === 'CUSTOM'
                    ? 'bg-purple-500/20 text-purple-300 border border-purple-500/40'
                    : 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                }`}
              >
                {activeLayoutView === 'CUSTOM' ? 'Custom (Click-to-Swap Active)' : 'Baseline (Read-Only)'}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <div className="hidden sm:flex items-center gap-2 text-[9px] text-slate-300">
                {RANK_BANDS.map((band) => (
                  <span key={band.label} className="flex items-center gap-1">
                    <span className="w-2.5 h-2.5 rounded-sm" style={{ backgroundColor: band.bg }} />
                    {band.label}
                  </span>
                ))}
              </div>
              <button
                type="button"
                data-testid="minimap-toggle-btn"
                aria-expanded={isExpanded}
                onClick={onToggleExpand}
                className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-[10px] font-bold border border-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
              >
                Collapse (M / Esc)
              </button>
            </div>
          </div>

          {/* Selection Banner (Fixed height or crisp alert when Slot A selected) */}
          {selectedSlotId !== null ? (
            <div
              data-testid="minimap-selection-banner"
              className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl bg-cyan-950/90 border border-cyan-400/70 text-cyan-200 text-[11px] font-semibold"
            >
              <span>
                {`Slot #${selectedSlotId} selected (SKU ${selectedProd?.stock_code || 'Empty'}) — click Slot B to swap, or press Esc to cancel`}
              </span>
              <button
                type="button"
                onClick={onCancelSelection}
                className="px-2 py-0.5 rounded bg-cyan-500/20 hover:bg-cyan-500/35 text-cyan-100 text-[10px] font-bold border border-cyan-400/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300"
              >
                Cancel
              </button>
            </div>
          ) : (
            <div
              data-testid="minimap-hover-readout"
              className="px-3 py-1.5 rounded-xl bg-slate-950/80 border border-slate-800 text-[11px] text-slate-300 flex items-center justify-between gap-2 min-h-[30px]"
            >
              {hoveredSlot && hoveredProd ? (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 truncate">
                  <span className="font-bold text-white">{`Slot #${hoveredSlot.slotId} (${hoveredSlot.bayName})`}</span>
                  <span className="font-mono text-sky-300">{`SKU ${hoveredProd.stock_code}`}</span>
                  <span className="text-slate-400 truncate max-w-[190px]">{hoveredProd.description}</span>
                  <span className="text-amber-300 font-semibold">{`Rank #${hoveredProd.rank}`}</span>
                  <span className="text-emerald-300 font-semibold">{`${hoveredProd.pick_frequency} picks`}</span>
                  <span className="text-indigo-300 font-mono">{`${hoveredSlot.dockDistance.toFixed(1)} m`}</span>
                </div>
              ) : (
                <span className="text-slate-400">
                  Hover any slot for SKU, rank, picks, and dock distance. Click Slot A → Slot B to swap.
                </span>
              )}
            </div>
          )}

          {/* 2-Layer Aligned Interactive Grid + Canvas Overlay */}
          <div
            ref={gridWrapperRef}
            className="relative w-full bg-slate-950 rounded-xl border border-slate-800 overflow-hidden p-1"
            style={{ aspectRatio: `${gridW} / ${gridH}` }}
          >
            <MiniMapSlotGrid
              gridW={gridW}
              gridH={gridH}
              dockCoord={dockCoord}
              slots={slots}
              activeLayoutMap={activeLayoutMap}
              selectedSlotId={selectedSlotId}
              hoveredSlotId={hoveredSlotId}
              isExpanded={true}
              onSlotClick={onSlotClick}
              onSlotHover={onSlotHover}
            />
            <MiniMapLiveCanvas
              containerRef={gridWrapperRef}
              gridW={gridW}
              gridH={gridH}
              fleetSize={fleetSize}
              activeWorkerId={activeWorkerId}
              viewMode={viewMode}
              workerConfigs={workerConfigs}
              fleetTripsRef={fleetTripsRef}
              otherPickersRef={otherPickersRef}
              fpvStateRef={fpvStateRef}
              freelookRef={freelookRef}
              overlayHz={overlayHz}
            />
          </div>
        </section>
      ) : (
        /* Compact Bottom-Left Preview */
        <div className="w-[236px] bg-slate-900/90 backdrop-blur-md p-2 rounded-2xl border border-slate-700/70 shadow-2xl space-y-1.5">
          <div className="flex items-center justify-between gap-1.5 px-0.5">
            <span className="text-[10px] font-black tracking-wide text-slate-200 uppercase">
              🗺️ Live Map
            </span>
            <button
              type="button"
              data-testid="minimap-toggle-btn"
              aria-expanded={isExpanded}
              onClick={onToggleExpand}
              className="px-2 py-0.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-sky-300 text-[10px] font-bold border border-slate-700 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
            >
              Expand (M)
            </button>
          </div>
          <div
            ref={gridWrapperRef}
            onClick={onToggleExpand}
            role="button"
            tabIndex={0}
            aria-label="Open interactive slotting mini-map"
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onToggleExpand();
              }
            }}
            className="relative w-full bg-slate-950 rounded-lg border border-slate-800 overflow-hidden p-0.5 cursor-pointer hover:border-sky-500/60 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
            style={{ aspectRatio: `${gridW} / ${gridH}` }}
          >
            <MiniMapSlotGrid
              gridW={gridW}
              gridH={gridH}
              dockCoord={dockCoord}
              slots={slots}
              activeLayoutMap={activeLayoutMap}
              selectedSlotId={selectedSlotId}
              hoveredSlotId={hoveredSlotId}
              isExpanded={false}
              onSlotClick={onSlotClick}
              onSlotHover={onSlotHover}
            />
            <MiniMapLiveCanvas
              containerRef={gridWrapperRef}
              gridW={gridW}
              gridH={gridH}
              fleetSize={fleetSize}
              activeWorkerId={activeWorkerId}
              viewMode={viewMode}
              workerConfigs={workerConfigs}
              fleetTripsRef={fleetTripsRef}
              otherPickersRef={otherPickersRef}
              fpvStateRef={fpvStateRef}
              freelookRef={freelookRef}
              overlayHz={overlayHz}
            />
          </div>
        </div>
      )}
    </div>
  );
}
