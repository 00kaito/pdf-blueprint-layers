import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {v4 as uuidv4} from 'uuid';
import {useDocument, useUI} from '@/lib/editor-context';
import {Document, pdfjs} from 'react-pdf';
import {CANVAS_BASE_HEIGHT, CANVAS_BASE_WIDTH, cappedPixelRatio, DEFAULT_ICON_SIZE, PAGE_CANVAS_PIXELS} from '@/core/constants';
import type {PDFDocumentProxy, PDFPageProxy} from 'pdfjs-dist';
import {getVisualDimensions} from '@/core/pdf-math';
import {Upload} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {useDrawing} from '@/hooks/useDrawing';
import {usePinchZoom} from '@/hooks/usePinchZoom';
import {pageCssHeight, usePdfPage} from '@/hooks/usePdfPage';
import {useMeasure} from '@/hooks/useMeasure';
import {useSpacePan} from '@/hooks/useSpacePan';
import {useFingerPan} from '@/hooks/useFingerPan';
import {useStylusGuidance} from '@/hooks/useStylusGuidance';
import {MARQUEE_IGNORE, useMarquee} from '@/hooks/useMarquee';
import {toolForKey} from '@/lib/tool-shortcuts';
import {isStrokeTool, isTapTool} from '@/core/pointer-input';
import {feetPerUnit, formatFeet} from '@/core/measure';
import type {Box} from '@/core/snapping';
import {ObjectRenderer} from './Canvas/ObjectRenderer';
import {DrawingLayer} from './Canvas/DrawingLayer';
import {MeasureLayer} from './Canvas/MeasureLayer';
import {PathMeasureLayer} from './Canvas/PathMeasureLayer';
import {GuidesLayer} from './Canvas/GuidesLayer';
import {OverlayDocument} from './Canvas/OverlayDocument';
import {PdfDetailLayer} from './Canvas/PdfDetailLayer';
import {PdfPageCanvas} from './Canvas/PdfPageCanvas';
import {RouteLayer} from './Canvas/RouteLayer';
import {CoverageLayer} from './Canvas/CoverageLayer';
import {PlacementPreview, previewCoverageObjects, usePlacementProposal} from './Canvas/PlacementPreview';
import {AutoPlaceCamerasDialog} from './AutoPlaceCamerasDialog';
import {CropLayer} from './Canvas/CropLayer';
import {useRouteDrawing} from '@/hooks/useRouteDrawing';
import {useWallDrawing} from '@/hooks/useWallDrawing';
import {usePathMeasure} from '@/hooks/usePathMeasure';
import {useJumperDrawing} from '@/hooks/useJumperDrawing';
import {JumperLayer} from './Canvas/JumperLayer';
import {allJumpers, cablesColor, jumperCounts, jumperFeet, objectsWaitingForJumpers} from '@/core/jumpers';
import {WallPreview} from './Canvas/WallPreview';
import {
  computeCableRuns, getRacks, hasCables, isCableDevice, rackColorMap, rackLabel, runFeet, SHARED_ROUTE_COLOR,
} from '@/core/cable-routing';
import {useCurrentUser} from '@/hooks/useAuth';
import { useIsMobile } from '@/hooks/use-mobile';
import {useToast} from '@/hooks/use-toast';
import {TAPE_NEEDS_SCALE} from './Toolbar/PathMeasureButton';
import {floodFillRegion} from '@/core/flood-fill';
import 'react-pdf/dist/Page/AnnotationLayer.css';
import 'react-pdf/dist/Page/TextLayer.css';

/** Shift-drag moves objects in steps of this many feet. */
const DRAG_STEP_FEET = 0.5;

// Set worker URL to local Vite asset using the standard URL constructor
pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();

/** Widgets that use keys themselves: Esc, letters and arrows pressed there are theirs, not the plan's. */
const MENU_OR_DIALOG = '[role="menu"], [role="listbox"], [role="dialog"]';
const KEY_WIDGETS = `${MENU_OR_DIALOG}, [role="slider"], [role="tablist"], [role="radiogroup"]`;

/** Arrow keys: move direction, and the turn with Ctrl (right / up = clockwise). */
const ARROW_KEYS: Record<string, { dx: number; dy: number; turn: number }> = {
  ArrowLeft: { dx: -1, dy: 0, turn: -1 },
  ArrowRight: { dx: 1, dy: 0, turn: 1 },
  ArrowUp: { dx: 0, dy: -1, turn: 1 },
  ArrowDown: { dx: 0, dy: 1, turn: -1 },
};
/** Arrow-key move in screen pixels (the same on screen at any zoom); with Shift. */
const NUDGE_PX = 2;
const NUDGE_BIG_PX = 10;

export const Canvas = () => {
  const { data: user } = useCurrentUser();
  const isMobile = useIsMobile();
  const isTech = user?.role === 'TECH';
  const { state: docState, dispatch } = useDocument();
  const { state: uiState } = useUI();
  const scrollRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const pageCanvasRef = useRef<HTMLCanvasElement>(null);
  const detailCanvasRef = useRef<HTMLCanvasElement>(null);
  const { toast } = useToast();
  const { drawingPath, isDrawing, onPointerDown } = useDrawing(containerRef as React.RefObject<HTMLDivElement>);
  const measure = useMeasure(containerRef as React.RefObject<HTMLDivElement>);
  const marquee = useMarquee(containerRef as React.RefObject<HTMLDivElement>);
  const route = useRouteDrawing(containerRef as React.RefObject<HTMLDivElement>);
  const wall = useWallDrawing(containerRef as React.RefObject<HTMLDivElement>);
  const pathMeasure = usePathMeasure(containerRef as React.RefObject<HTMLDivElement>);
  const jumperTool = useJumperDrawing(containerRef as React.RefObject<HTMLDivElement>);
  const jumperLinks = useMemo(() => allJumpers(docState.objects), [docState.objects]);
  const jumperCountById = useMemo(() => jumperCounts(jumperLinks), [jumperLinks]);
  const waitingForJumpers = useMemo(() => objectsWaitingForJumpers(jumperLinks), [jumperLinks]);
  const jumperDraftFrom = jumperTool.draft ? docState.objects.find(o => o.id === jumperTool.draft!.fromId) : undefined;
  // Auto-placement proposal: drawn instead of the plan's own cameras until applied / cancelled.
  const placementProposal = usePlacementProposal();
  const placementPreview = placementProposal.preview;
  const coverageObjects = useMemo(
    () => (placementPreview ? previewCoverageObjects(docState.objects, placementPreview) : docState.objects),
    [placementPreview, docState.objects],
  );
  const spacePan = useSpacePan(scrollRef as React.RefObject<HTMLDivElement>);
  const { lastPointerTypeRef } = useStylusGuidance(scrollRef as React.RefObject<HTMLDivElement>);
  const shortcutStateRef = useRef({ tool: uiState.tool, hasCalibration: !!docState.measureCalibration });
  shortcutStateRef.current = { tool: uiState.tool, hasCalibration: !!docState.measureCalibration };
  /** Selected objects the keyboard may move / resize / turn (not on a locked layer), and the zoom. */
  const keyEditRef = useRef({ ids: [] as string[], scale: 1 });
  {
    const locked = new Set(docState.layers.filter(l => l.locked).map(l => l.id));
    const selected = new Set(uiState.selectedObjectIds);
    keyEditRef.current = {
      ids: docState.objects.filter(o => selected.has(o.id) && !locked.has(o.layerId)).map(o => o.id),
      scale: uiState.scale,
    };
  }

  // Stable for the memoised ObjectRenderers; reads the current objects only when a drag needs them.
  const snapSourceRef = useRef({ objects: docState.objects, layers: docState.layers });
  snapSourceRef.current = { objects: docState.objects, layers: docState.layers };
  /** Shift-drag step: 0.5 ft (needs the measuring scale), following the tape when there is one. */
  const ftPerUnitValue = feetPerUnit(docState.measureCalibration);
  const dragStep = useMemo(
    () => ftPerUnitValue ? { step: DRAG_STEP_FEET / ftPerUnitValue, tape: uiState.measureTape } : null,
    [ftPerUnitValue, uiState.measureTape],
  );

  const getSnapTargets = useCallback((excludeId: string): Box[] => {
    const { objects, layers } = snapSourceRef.current;
    const visible = new Set(layers.filter(l => l.visible).map(l => l.id));
    return objects
      .filter(o => o.id !== excludeId && o.type !== 'path' && !o.isFill && visible.has(o.layerId))
      .map(o => ({ x: o.x, y: o.y, width: o.width, height: o.height }));
  }, []);
  // The doc is kept with the file it was loaded from: on a blueprint replacement react-pdf destroys
  // the old document at once, before the new one loads, and its pages must not be rendered again.
  const [loadedPdf, setLoadedPdf] = useState<{ file: unknown; doc: PDFDocumentProxy } | null>(null);
  const pdfDoc = loadedPdf && docState.pdfFile && loadedPdf.file === docState.pdfFile ? loadedPdf.doc : null;
  const pdfPage = usePdfPage(pdfDoc, uiState.currentPage, (page: PDFPageProxy) => {
    const [x1, y1, x2, y2] = page.view;
    const { vW, vH } = getVisualDimensions(x2 - x1, y2 - y1, page.rotate || 0);
    dispatch({ type: 'SET_PDF_DIMENSIONS', payload: { width: vW, height: vH } });
  });
  const pageCssW = CANVAS_BASE_WIDTH * uiState.scale;
  const pageCssH = pdfPage ? pageCssHeight(pdfPage, pageCssW) : docState.pdfCanvasHeight * uiState.scale;
  // The whole-page canvas is capped (mobile browsers cannot draw huge canvases, and re-rendering
  // it would be slow); PdfDetailLayer draws the visible part sharp on top when it is.
  const pagePixelRatio = cappedPixelRatio(pageCssW, pageCssH, PAGE_CANVAS_PIXELS);

  /** Cable run of the one selected device, drawn on the plan with its length. */
  const selectedDevice = uiState.selectedObjectIds.length === 1
    ? docState.objects.find(o => o.id === uiState.selectedObjectIds[0] && isCableDevice(o))
    : undefined;
  const racks = useMemo(() => getRacks(docState.objects), [docState.objects]);
  const rackColors = useMemo(() => rackColorMap(docState.objects), [docState.objects]);
  const rackOptions = useMemo(
    () => racks.map(r => ({ id: r.id, label: rackLabel(racks, r.id), color: rackColors.get(r.id)! })),
    [racks, rackColors],
  );
  const cableRuns = useMemo(
    () => computeCableRuns(docState.objects, docState.cableRoutes),
    [docState.objects, docState.cableRoutes],
  );
  /** With several IDFs every device shows the colour of the IDF its cables go to. */
  /** A technician's move waiting for "send as request?", shown on its object. */
  const draftMove = (objId: string) => {
    const c = state.techRequestDraft?.objectId === objId ? state.techRequestDraft.changes : null;
    return c && c.x !== undefined && c.y !== undefined ? { x: c.x, y: c.y } : undefined;
  };
  const idfColorOf = (objId: string) => {
    if (racks.length < 2 || !uiState.showCableRoutes) return undefined;
    const rackId = rackColors.has(objId) ? objId : cableRuns.get(objId)?.rackId;
    return rackId ? rackColors.get(rackId) : undefined;
  };
  const selectedRun = useMemo(() => {
    if (!selectedDevice || !hasCables(selectedDevice)) return null;
    const run = cableRuns.get(selectedDevice.id);
    if (!run) return null;
    const feet = runFeet(run, selectedDevice, docState.measureCalibration, docState.lvSettings);
    return {
      path: run.path,
      estimated: !run.routed,
      color: rackColors.get(run.rackId) ?? '#2563eb',
      label: `${racks.length > 1 ? `${rackLabel(racks, run.rackId)} · ` : ''}${feet !== null ? formatFeet(Math.round(feet)) : 'no scale'}${run.routed ? '' : ' (est.)'}`,
    };
  }, [selectedDevice, cableRuns, racks, rackColors, docState.measureCalibration, docState.lvSettings]);

  useEffect(() => {
    // Technicians have the select tool and the path measure only.
    if (isTech && uiState.tool !== 'select' && uiState.tool !== 'path-measure') {
      dispatch({ type: 'SET_TOOL', payload: 'select' });
    }
  }, [isTech, uiState.tool, dispatch]);

  const state = { ...docState, ...uiState };

  // Gesture guard shared by Pencil drawing, finger panning and two-finger zoom.
  const drawGuardRef = useRef({ tool: state.tool, stylusOnly: state.stylusOnly, isDrawing });
  drawGuardRef.current = { tool: state.tool, stylusOnly: state.stylusOnly, isDrawing: isDrawing || measure.isMeasuring || marquee.isSelecting };
  const fingerPan = useFingerPan(
    scrollRef as React.RefObject<HTMLDivElement>,
    state.stylusOnly && isStrokeTool(state.tool),
    () => drawGuardRef.current.isDrawing,
  );
  usePinchZoom(
    scrollRef as React.RefObject<HTMLDivElement>,
    containerRef as React.RefObject<HTMLDivElement>,
    () => drawGuardRef.current.isDrawing,
  );
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    // `touchType` is Safari-only and missing from the DOM typings.
    const isStylus = (e: TouchEvent) =>
      Array.from(e.changedTouches).some(t => (t as Touch & { touchType?: string }).touchType === 'stylus');
    // Safety net for iPadOS Safari, which may still scroll / zoom a scrolling container despite
    // `touch-action: none` — and then cancels the pointer (pointercancel), dropping the stroke.
    // Cancelling the touch events does not stop pointer events, so the tools keep working.
    const onTouchStart = (e: TouchEvent) => {
      const { tool, stylusOnly } = drawGuardRef.current;
      // Controls on the plan (calibration length dialog, tape ✕) keep their taps and focus.
      if ((e.target as Element).closest('button, input, textarea, select, a, [role="dialog"], [data-no-marquee]')) return;
      if (isStrokeTool(tool)) {
        // A stylus always draws; a single finger draws unless stylus-only (then useFingerPan pans).
        // Two fingers are usePinchZoom's (it cancels its own touchmoves).
        if (isStylus(e) || (!stylusOnly && e.touches.length === 1)) e.preventDefault();
        return;
      }
      // Select tool: a stylus on empty canvas draws a selection rectangle — objects and buttons keep their taps.
      if (tool === 'select' && isStylus(e) && !(e.target as Element).closest(MARQUEE_IGNORE)) e.preventDefault();
    };
    const onTouchMove = (e: TouchEvent) => {
      if (drawGuardRef.current.isDrawing && e.cancelable) e.preventDefault();
    };
    scroller.addEventListener('touchstart', onTouchStart, { passive: false });
    scroller.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => {
      scroller.removeEventListener('touchstart', onTouchStart);
      scroller.removeEventListener('touchmove', onTouchMove);
    };
  }, []);
  const mousePosRef = useRef({ x: 0, y: 0 });
  const jumperLinksRef = useRef(jumperLinks);
  jumperLinksRef.current = jumperLinks;

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!containerRef.current) return;
      const rect = containerRef.current.getBoundingClientRect();
      // Calculate coordinates relative to the canvas, accounting for scale
      mousePosRef.current = {
        x: (e.clientX - rect.left) / state.scale,
        y: (e.clientY - rect.top) / state.scale
      };
    };

    window.addEventListener('mousemove', handleMouseMove);
    return () => window.removeEventListener('mousemove', handleMouseMove);
  }, [state.scale]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Leave shortcuts (delete, undo…) to the field if user is typing in an input or contentEditable
      if (
        e.target instanceof HTMLInputElement || 
        e.target instanceof HTMLTextAreaElement ||
        (e.target as HTMLElement).isContentEditable
      ) {
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !isTech) {
        const key = e.key.toLowerCase();
        if (key === 'z' && !e.shiftKey) {
          e.preventDefault();
          dispatch({ type: 'UNDO' });
          return;
        }
        if (key === 'y' || (key === 'z' && e.shiftKey)) {
          e.preventDefault();
          dispatch({ type: 'REDO' });
          return;
        }
      }

      // Esc, one press = one step: the tool hooks end what is in progress first (capture phase, and
      // they mark the key handled); otherwise Esc leaves the tool, and in Select drops the selection.
      // The overlay hand tool, menus and dialogs handle their own Esc.
      if (
        e.key === 'Escape' && !e.defaultPrevented &&
        !(e.target as HTMLElement).closest?.(MENU_OR_DIALOG)
      ) {
        const { tool } = shortcutStateRef.current;
        if (tool !== 'select' && tool !== 'pan-overlay') dispatch({ type: 'SET_TOOL', payload: 'select' });
        else if (tool === 'select' && (state.selectedObjectIds.length > 0 || state.selectedRouteId || state.selectedJumperId)) {
          dispatch({ type: 'SELECT_OBJECT', payload: null });
        }
        return;
      }

      if (isTech) return;

      // Selected objects, keyboard editing (the label field is not focused, so these do not type):
      // + / − resize by 10%, arrows move a few screen pixels (Shift: more), Ctrl + arrow turns 45°.
      // Not while a menu, list, slider or dialog has the keys (they use the arrows themselves).
      const { ids, scale } = keyEditRef.current;
      const widgetKeys = e.defaultPrevented
        || !!(e.target as HTMLElement).closest?.(KEY_WIDGETS);
      if (ids.length > 0 && !widgetKeys && !e.altKey && shortcutStateRef.current.tool === 'select') {
        const ctrl = e.ctrlKey || e.metaKey;
        if (!ctrl && (e.key === '+' || e.key === '=' || e.key === '-')) {
          e.preventDefault();
          dispatch({ type: 'SCALE_OBJECTS', payload: { ids, factor: e.key === '-' ? 0.9 : 1.1 } });
          return;
        }
        const arrow = ARROW_KEYS[e.key];
        if (arrow) {
          e.preventDefault();
          if (ctrl) {
            if (!e.repeat) dispatch({ type: 'ROTATE_OBJECTS', payload: { ids, steps: arrow.turn } });
          } else {
            const step = (e.shiftKey ? NUDGE_BIG_PX : NUDGE_PX) / scale;
            dispatch({ type: 'NUDGE_OBJECTS', payload: { ids, dx: arrow.dx * step, dy: arrow.dy * step } });
          }
          return;
        }
      }

      // Enter / F2 with objects selected: edit their label (the field gets the focus, its text
      // selected). Not any letter — the one-letter tool shortcuts must work whatever is selected.
      if (
        state.selectedObjectIds.length > 0 && (e.key === 'Enter' || e.key === 'F2') &&
        !e.ctrlKey && !e.metaKey && !e.altKey && !widgetKeys &&
        // Enter on a focused button / link presses it — not ours.
        !(e.target as HTMLElement).closest?.('button, a, [role="button"]')
      ) {
        // The options row's field comes first in the page; the properties panel's otherwise.
        const field = document.querySelector<HTMLInputElement>('[data-label-field]');
        if (field) {
          e.preventDefault();
          field.focus();
          field.select();
          return;
        }
      }

      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        const { tool, hasCalibration } = shortcutStateRef.current;
        const shortcut = toolForKey(e.key);
        // Not while a menu or dialog has the keys (its typeahead, or a letter typed over the plan).
        if (shortcut && !e.repeat && !widgetKeys) {
          e.preventDefault();
          // The tool already in use: nothing to do (SET_TOOL would also drop the selection).
          if (shortcut === tool) return;
          // The tape needs a scale (its button is disabled without one): say so instead of starting it.
          if (shortcut === 'measure' && !hasCalibration) {
            toast({ title: 'No scale set', description: TAPE_NEEDS_SCALE });
            return;
          }
          dispatch({ type: 'SET_TOOL', payload: shortcut });
          return;
        }
      }

      // Delete / Backspace remove the selection — except in the path measure, where Backspace takes
      // back its last point (usePathMeasure). The tool comes from the ref: this handler is not
      // re-created when the tool changes.
      const deleteKey = (e.key === 'Delete' || e.key === 'Backspace') && shortcutStateRef.current.tool !== 'path-measure';
      if (deleteKey && state.selectedJumperId) {
        const link = jumperLinksRef.current.find(l => l.jumper.id === state.selectedJumperId);
        if (link) dispatch({ type: 'DELETE_JUMPER', payload: { fromId: link.from.id, id: link.jumper.id } });
      } else if (deleteKey && state.selectedObjectIds.length > 0) {
        dispatch({ type: 'DELETE_OBJECTS', payload: state.selectedObjectIds });
      } else if (deleteKey && state.selectedRouteId) {
        dispatch({ type: 'DELETE_CABLE_ROUTE', payload: state.selectedRouteId });
      }

      if (e.ctrlKey || e.metaKey) {
        const key = e.key.toLowerCase();
        if (key === 'c') {
          e.preventDefault();
          dispatch({ type: 'COPY_OBJECT' });
        } else if (key === 'v') {
          e.preventDefault();
          const isIncremental = e.shiftKey;
          dispatch({ 
            type: 'PASTE_OBJECT', 
            payload: { ...mousePosRef.current, isIncremental } 
          });
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [state.selectedObjectIds, state.selectedRouteId, state.selectedJumperId, dispatch, isTech]);

  const handlePointerDown = (e: React.PointerEvent) => {
    if (state.tool === 'path-measure') { pathMeasure.onPointerDown(e); return; }
    if (isTech) return;
    if (state.tool === 'select') marquee.onPointerDown(e);
    else if (state.tool === 'draw') onPointerDown(e);
    else if (state.tool === 'measure' || state.tool === 'calibrate') measure.onPointerDown(e);
  };

  // Click (not pointerdown) so that a finger that starts scrolling never fills, stamps or deselects.
  const handleClick = (e: React.MouseEvent) => {
    if (state.tool === 'path-measure') { pathMeasure.onClick(e); return; }
    if (isTech) {
      dispatch({ type: 'SELECT_OBJECT', payload: null });
      return;
    }
    if (isStrokeTool(state.tool)) return;
    // Stylus only: a finger tap does not fill or stamp (it may still deselect).
    if (state.stylusOnly && isTapTool(state.tool) && lastPointerTypeRef.current === 'touch') return;
    if (state.tool === 'route') { route.onClick(e); }
    else if (state.tool === 'jumper') { jumperTool.onClick(e); }
    else if (state.tool === 'wall' || state.tool === 'area') { wall.onClick(e); }
    else if (state.tool === 'fill') { handleFill(e); }
    else if (state.tool === 'stamp' && state.activeLayerId && state.autoNumbering.enabled && state.autoNumbering.template) {
       const rect = containerRef.current?.getBoundingClientRect();
       if (rect) {
          const x = (e.clientX - rect.left) / state.scale, y = (e.clientY - rect.top) / state.scale;
          const template = state.autoNumbering.template;
          const size = DEFAULT_ICON_SIZE / state.scale;
          const name = `${state.autoNumbering.prefix}${state.autoNumbering.counter.toString().padStart(2, '0')}`;
          dispatch({
            type: 'ADD_OBJECT',
            payload: { 
              id: uuidv4(), 
              type: template.type, 
              name, 
              x: x - size/2, 
              y: y - size/2, 
              width: size, 
              height: size, 
              layerId: state.activeLayerId, 
              content: template.content, 
              color: template.color, 
              rotation: 0,
              status: 'PLANNED'
            }
          });
          dispatch({ type: 'INCREMENT_COUNTER' });
       }
    } else { dispatch({ type: 'SELECT_OBJECT', payload: null }); }
  };

  /** Paint-bucket: fills the enclosed area of the main blueprint under the cursor. */
  const handleFill = (e: React.MouseEvent) => {
    const source = pageCanvasRef.current;
    const rect = containerRef.current?.getBoundingClientRect();
    if (!source || !rect || !state.pdfFile) return;
    const x = (e.clientX - rect.left) / state.scale;
    const y = (e.clientY - rect.top) / state.scale;
    const result = floodFillRegion(source, x, y, state.fillColor);
    if (!result) {
      toast({ title: 'Nothing to fill', description: 'Click inside an area enclosed by lines, not on a line.' });
      return;
    }
    if (result.coverage > 0.5 && !window.confirm(
      `This fill covers ${Math.round(result.coverage * 100)}% of the page — the area is probably not closed. Fill anyway?`
    )) {
      return;
    }
    dispatch({
      type: 'ADD_FILL',
      payload: {
        newLayerId: uuidv4(),
        object: {
          id: uuidv4(),
          type: 'image',
          isFill: true,
          name: '',
          x: result.x,
          y: result.y,
          width: result.width,
          height: result.height,
          layerId: '', // set by the reducer to the Colors layer
          content: result.dataUrl,
          color: state.fillColor,
          opacity: state.fillOpacity,
          rotation: 0,
        },
      },
    });
  };


  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    if (isTech) return;
    const type = e.dataTransfer.getData('application/editor-object');
    const content = e.dataTransfer.getData('application/editor-content');
    if (type && state.activeLayerId) {
      const rect = containerRef.current?.getBoundingClientRect();
      if (rect) {
        const x = (e.clientX - rect.left) / state.scale, y = (e.clientY - rect.top) / state.scale;
        let baseW = DEFAULT_ICON_SIZE, baseH = DEFAULT_ICON_SIZE;
        if (type === 'text') { baseW = 200; baseH = 50; } else if (type === 'image') { baseW = 200; baseH = 200; }
        const width = baseW / state.scale, height = baseH / state.scale;
        dispatch({
          type: 'ADD_OBJECT',
          payload: { 
            id: uuidv4(), 
            type: type as any, 
            name: '', 
            x: x - width/2, 
            y: y - height/2, 
            width, 
            height, 
            layerId: state.activeLayerId, 
            content: content || (type === 'text' ? 'Double click to edit' : ''), 
            color: type === 'icon' ? '#ef4444' : '#000000', 
            rotation: 0, 
            fontSize: 16 / state.scale,
            status: 'PLANNED'
          }
        });
        dispatch({ type: 'SET_TOOL', payload: 'select' });
      }
    }
  };

  return (
    <div ref={scrollRef} data-canvas-scroller className={`flex-1 bg-muted/30 overflow-auto relative select-none${
      spacePan.panning || fingerPan.panning ? ' cursor-grabbing' : spacePan.spaceDown ? ' cursor-grab' : state.tool === 'fill' || state.tool === 'wall' || state.tool === 'area' || state.tool === 'path-measure' || state.tool === 'jumper' || isStrokeTool(state.tool) ? ' cursor-crosshair' : ''
    }`} 
      // Stroke tools suppress native Safari gestures for pen and touch. In stylus-only mode,
      // useFingerPan restores one-finger panning and usePinchZoom handles two fingers.
      style={{ touchAction: isStrokeTool(state.tool) ? 'none' : 'pan-x pan-y', WebkitTouchCallout: 'none' }}
      onPointerDown={handlePointerDown} onClick={handleClick}
      onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }} onDrop={handleDrop}
    >
      <div className="min-w-full min-h-full flex p-8">
        {/* shrink-0: the page keeps its zoomed width at once — flex would squeeze it to the view until the PDF canvas re-renders, and the scroll set after a zoom would be clamped. */}
        <div ref={containerRef} data-canvas-page className="relative shrink-0 shadow-lg origin-top-left bg-white m-auto" style={{ width: CANVAS_BASE_WIDTH * state.scale, minHeight: docState.pdfCanvasHeight * state.scale }}>
          {state.pdfFile ? (
            // Document only loads the file; the page is drawn by PdfPageCanvas (no blank frame on zoom).
            <Document file={state.pdfFile} onLoadSuccess={(doc: PDFDocumentProxy) => setLoadedPdf({ file: state.pdfFile, doc })} loading={null} className="border border-border bg-white">
              <PdfPageCanvas
                page={pdfPage}
                cssWidth={pageCssW}
                cssHeight={pageCssH}
                maxPixels={PAGE_CANVAS_PIXELS}
                canvasRef={pageCanvasRef as React.RefObject<HTMLCanvasElement>}
              />
            </Document>
          ) : null}
          {state.pdfFile ? (
            <PdfDetailLayer
              page={pdfPage}
              scale={state.scale}
              pageHeight={docState.pdfCanvasHeight}
              basePixelRatio={pagePixelRatio}
              scrollRef={scrollRef as React.RefObject<HTMLDivElement>}
              pageRef={containerRef as React.RefObject<HTMLDivElement>}
              baseCanvasRef={pageCanvasRef as React.RefObject<HTMLCanvasElement>}
              canvasRef={detailCanvasRef as React.RefObject<HTMLCanvasElement>}
            />
          ) : (
             <div className="bg-white flex flex-col gap-4 items-center justify-center text-muted-foreground border border-dashed border-border relative" style={{ width: CANVAS_BASE_WIDTH * state.scale, height: CANVAS_BASE_HEIGHT * state.scale }}>
               <p>No PDF Loaded</p>
               {!isTech && (
                 <>
                   <input type="file" accept="application/pdf" onChange={(e) => { const file = e.target.files?.[0]; if (file) dispatch({ type: 'SET_PDF', payload: file }); }} className="absolute inset-0 w-full h-full opacity-0 cursor-pointer" />
                   <Button variant="outline" size="sm"><Upload className="mr-2 h-4 w-4" />Upload PDF</Button>
                 </>
               )}
             </div>
          )}

          <OverlayDocument />
          <DrawingLayer 
            drawingPath={drawingPath} 
            isDrawing={isDrawing} 
            objects={state.objects}
            layers={state.layers}
            scale={state.scale}
            selectedObjectIds={state.selectedObjectIds}
            drawColor={state.drawColor}
            drawStrokeWidth={state.drawStrokeWidth}
            clickThrough={state.tool === 'wall' || state.tool === 'area' || state.tool === 'route'}
          />
          <MeasureLayer
            tool={state.tool}
            scale={state.scale}
            calibration={state.measureCalibration}
            line={measure.line}
            tape={state.measureTape}
            onRemoveTape={() => dispatch({ type: 'SET_MEASURE_TAPE', payload: null })}
            pendingCalibration={measure.pendingCalibration}
            onCancelCalibration={measure.clearPendingCalibration}
            onCalibrate={(calibration) => {
              dispatch({ type: 'SET_MEASURE_CALIBRATION', payload: calibration });
              measure.clearPendingCalibration();
              dispatch({ type: 'SET_TOOL', payload: 'measure' });
              toast({ title: 'Scale set', description: `Reference line = ${formatFeet(calibration.feet)}${docState.projectId ? ', saved with the project' : ''}. Drag to measure any distance.` });
            }}
          />
          <PathMeasureLayer
            points={pathMeasure.points}
            hover={pathMeasure.hover}
            scale={state.scale}
            ftPerUnit={ftPerUnitValue}
            onRemove={pathMeasure.clear}
          />
          {marquee.rect && (
            <div
              className="absolute pointer-events-none border border-primary bg-primary/10 rounded-[1px]"
              style={{
                left: marquee.rect.x * state.scale,
                top: marquee.rect.y * state.scale,
                width: marquee.rect.width * state.scale,
                height: marquee.rect.height * state.scale,
                zIndex: 45,
              }}
              data-testid="selection-rect"
            />
          )}
          <CoverageLayer
            objects={coverageObjects}
            layers={docState.layers}
            scale={state.scale}
            ftPerUnit={ftPerUnitValue}
            visible={uiState.showCameraCoverage || !!placementPreview}
            solid={uiState.coverageSolid}
          />
          <RouteLayer
            routes={state.cableRoutes}
            scale={state.scale}
            colors={rackColors}
            racks={rackOptions}
            onSetRouteRack={(id, rackId) => dispatch({ type: 'SET_CABLE_ROUTE_RACK', payload: { id, rackId } })}
            drawingColor={(route.rackId && rackColors.get(route.rackId)) || SHARED_ROUTE_COLOR}
            visible={state.showCableRoutes || state.tool === 'route'}
            selectable={state.tool === 'select' && !isTech}
            selectedRouteId={state.selectedRouteId}
            onSelectRoute={(id) => dispatch({ type: 'SELECT_CABLE_ROUTE', payload: id })}
            onDeleteRoute={(id) => dispatch({ type: 'DELETE_CABLE_ROUTE', payload: id })}
            drawing={route.points}
            hover={route.hover}
            run={state.showCableRoutes || state.tool === 'route' ? selectedRun : null}
          />
          <JumperLayer
            links={jumperLinks}
            scale={state.scale}
            focusIds={state.selectedObjectIds}
            showAll={state.showJumpers || state.tool === 'jumper'}
            filter={state.jumperFilter}
            statusColors={state.showStatusColors}
            selectedJumperId={state.selectedJumperId}
            lengthOf={(link) => jumperFeet(link, docState.measureCalibration, docState.lvSettings)}
            editable={!isTech}
            // Not in the jumper tool: there a click on an object (where lines start) picks the object.
            interactive={state.tool === 'select'}
            draft={jumperTool.draft && jumperDraftFrom
              ? { from: jumperDraftFrom, points: jumperTool.draft.points, hover: jumperTool.hover, color: cablesColor(state.jumperCables) }
              : null}
            target={jumperTool.targetId ? docState.objects.find(o => o.id === jumperTool.targetId) ?? null : null}
            targetIsEnd={!!jumperTool.draft}
            targetColor={cablesColor(state.jumperCables)}
            onSelect={(link) => {
              dispatch({ type: 'SELECT_OBJECT', payload: link.from.id });
              dispatch({ type: 'SELECT_JUMPER', payload: link.jumper.id });
            }}
            onGoTo={(id) => dispatch({ type: 'SELECT_OBJECT', payload: id })}
            onUpdate={(link, updates) => dispatch({ type: 'UPDATE_JUMPER', payload: { fromId: link.from.id, id: link.jumper.id, updates } })}
            onDelete={(link) => dispatch({ type: 'DELETE_JUMPER', payload: { fromId: link.from.id, id: link.jumper.id } })}
          />
          <WallPreview points={wall.points} hover={wall.hover} scale={state.scale} closed={state.tool === 'area'} />
          <GuidesLayer scale={state.scale} tape={state.measureTape} ftPerUnit={feetPerUnit(state.measureCalibration)} />

          {state.objects.map((obj) => {
            const layer = state.layers.find(l => l.id === obj.layerId);
            if (!layer?.visible || obj.type === 'path') return null;
            // Phone: no dragging (it fights with scrolling) — the bottom bar's Move places the object instead.
            const disableMovement = isMobile;
            return (
              <ObjectRenderer 
                key={obj.id} 
                obj={obj} 
                layer={layer} 
                scale={state.scale}
                tool={state.tool}
                selectedObjectIds={state.selectedObjectIds}
                showStatusColors={state.showStatusColors}
                showMountHeight={state.showMountHeights}
                draftMove={draftMove(obj.id)}
                disableMovement={disableMovement}
                snapEnabled={state.snapEnabled}
                getSnapTargets={getSnapTargets}
                pageHeight={docState.pdfCanvasHeight}
                dragStep={dragStep}
                touchLayout={state.ipadMode && !isMobile}
                idfColor={idfColorOf(obj.id)}
                labelFontSize={docState.exportSettings.labelFontSize}
                localLabelOffset={uiState.localLabelOffsets[obj.id]}
                techPermissions={docState.lvSettings.techPermissions}
                jumperCables={jumperCountById.get(obj.id)?.cables}
                jumperLines={jumperCountById.get(obj.id)?.jumpers}
                jumperPending={waitingForJumpers.has(obj.id)}
                noCables={uiState.showCableRoutes && isCableDevice(obj) && obj.change !== 'REMOVE' && !hasCables(obj)}
              />
            );
          })}
          {placementPreview && (
            <PlacementPreview cameras={placementPreview.cameras} scale={state.scale} onApply={placementProposal.apply} />
          )}
          {uiState.exportStep === 'crop' && docState.exportSettings.crop && (
            <CropLayer
              crop={docState.exportSettings.crop}
              scale={state.scale}
              pageW={CANVAS_BASE_WIDTH}
              pageH={docState.pdfCanvasHeight}
              touchLayout={state.ipadMode || isMobile}
              onChange={(crop) => dispatch({ type: 'SET_EXPORT_SETTINGS', payload: { crop } })}
              onDone={() => dispatch({ type: 'SET_EXPORT_STEP', payload: 'dialog' })}
            />
          )}
        </div>
      </div>
      <AutoPlaceCamerasDialog />
    </div>
  );
};
