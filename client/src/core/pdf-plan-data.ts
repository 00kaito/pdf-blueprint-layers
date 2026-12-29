import {AFRelationship, decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFPage, PDFRawStream, PDFString} from 'pdf-lib';
import type {DocumentState, EditorObject, ExportCrop} from '@/lib/types';
import {CANVAS_BASE_WIDTH} from './constants';
import {feetPerUnit} from './measure';
import {MOUNT_CEILING, mountHeightIn, objectTypeName} from './lv-icons';
import {cameraSpec, isCamera} from './camera-coverage';
import {computeCableRuns, getRacks, isCableDevice, runFeet} from './cable-routing';
import {getVisualDimensions} from './pdf-math';
import {APP_COMMIT, APP_VERSION} from '@/lib/version';

/**
 * The plan's data inside the exported PDF, as an attached JSON file (PDF/A-3 style "associated file"):
 * the whole project (to import it back with nothing but the PDF) plus a 3D view of it already worked
 * out — each device's position in feet and its height above the floor, ceiling and rack heights,
 * cable runs — so a 3D viewer needs no knowledge of the app.
 */

export const PLAN_DATA_FILE = 'pdf-blueprint-plan.json';
export const PLAN_DATA_SCHEMA = 'pdf-blueprint-layers/plan';
export const PLAN_DATA_VERSION = 1;

/** Measuring scale stored in the blueprint itself (AutoCAD writes it as /VP viewports with a /Measure). */
export type PdfViewport = {
  /** Viewport box in PDF points (unrotated page space). */
  bbox: [number, number, number, number];
  /** Real units per PDF point along x (/Measure /X /C) and the unit's name (often empty in AutoCAD files). */
  unitsPerPoint: number;
  unit: string;
  ratio: string;
};

export const readViewports = (page: PDFPage): PdfViewport[] => {
  const vp = page.node.lookupMaybe(PDFName.of('VP'), PDFArray);
  if (!vp) return [];
  const text = (o: unknown) => (o instanceof PDFString || o instanceof PDFHexString ? o.decodeText() : '');
  return vp.asArray().flatMap(r => {
    const v = page.doc.context.lookup(r);
    if (!(v instanceof PDFDict)) return [];
    const bbox = v.lookupMaybe(PDFName.of('BBox'), PDFArray)?.asArray().map(n => (page.doc.context.lookup(n) as PDFNumber).asNumber());
    const measure = v.lookupMaybe(PDFName.of('Measure'), PDFDict);
    const x = measure?.lookupMaybe(PDFName.of('X'), PDFArray)?.lookup(0);
    if (!bbox || bbox.length !== 4 || !(x instanceof PDFDict)) return [];
    const c = x.lookup(PDFName.of('C'));
    return [{
      bbox: bbox as PdfViewport['bbox'],
      unitsPerPoint: c instanceof PDFNumber ? c.asNumber() : 0,
      unit: text(x.lookup(PDFName.of('U'))).trim(),
      ratio: text(measure!.lookup(PDFName.of('R'))).trim(),
    }];
  });
};

/** Fields left out of the PDF: server links (photos), people's ids and internal threads. */
const PRIVATE_FIELDS = ['photos', 'photoBy', 'comments', 'techRequest', 'requestResult', 'editedBy', 'statusUpdatedBy', 'changeUpdatedBy'] as const;

/** Object content the PDF can carry: icon keys and inline images; links to the server are dropped. */
const portableContent = (c: string | undefined) => (c && /^(blob:|\/api\/|https?:)/.test(c) ? undefined : c);

const sanitize = (o: EditorObject): EditorObject => {
  const copy: EditorObject = { ...o, content: portableContent(o.content) };
  for (const f of PRIVATE_FIELDS) delete (copy as Record<string, unknown>)[f];
  return copy;
};

export type PlanData3dDevice = {
  id: string;
  name: string;
  type: string;
  layerId: string;
  /** Centre on the floor plan, feet from the plan's top-left corner (x right, y down as the plan is read). */
  xFt: number;
  yFt: number;
  /** Height above the finished floor, feet (ceiling devices: the ceiling height; null when unknown). */
  zFt: number | null;
  ceiling: boolean;
  /** Turn on the plan, degrees clockwise (cameras: direction they look). */
  rotationDeg: number;
  widthFt: number;
  depthFt: number;
  cables: { type: string; count: number }[];
  /** Home run to the rack: rack id, length with slack and drops (ft), whether it follows drawn routes. */
  run: { rackId: string; lengthFt: number | null; routed: boolean } | null;
  camera?: { rangeFt: number; angleDeg: number };
  status?: string;
  change?: string;
};

export type PlanData = {
  schema: typeof PLAN_DATA_SCHEMA;
  version: number;
  app: { version: string; commit: string };
  exportedAt: string;
  /** The plan page: its index in this PDF, the source page, size / rotation before the crop, and the crop. */
  page: { index: number; sourcePageNumber: number; widthPt: number; heightPt: number; rotation: number; crop: ExportCrop | null };
  /**
   * Canvas units (what `project` uses): x right, y down on the page as displayed (rotation applied),
   * CANVAS_BASE_WIDTH across. PDF point of (x, y) in the uncropped page = getPhysicalCoords(x·k, y·k).
   */
  coordinates: { canvasBaseWidth: number; pointsPerCanvasUnit: number; feetPerCanvasUnit: number | null; viewports: PdfViewport[] };
  /** Layers in this PDF: the blueprint's own (by name) and the app's (`project.layers`, same names). */
  pdfLayers: { source: string[]; app: { id: string; name: string; visible: boolean }[] };
  /** Ready-made 3D scene: floor plan in feet, heights in feet. Empty without a measuring scale. */
  scene3d: {
    unit: 'ft';
    ceilingHeightFt: number | null;
    rackHeightFt: number | null;
    planWidthFt: number | null;
    planDepthFt: number | null;
    devices: PlanData3dDevice[];
    /** Cable routes (trays / J-hooks) at ceiling height: points in feet. */
    routes: { id: string; rackId: string | null; points: { xFt: number; yFt: number }[] }[];
    /** Blindspot walls and coverage areas: outlines in feet. */
    outlines: { id: string; kind: string; layerId: string; points: { xFt: number; yFt: number }[] }[];
  };
  /** The project, as in the app's project.json (photos, comments and people left out). */
  project: Pick<DocumentState, 'layers' | 'objects' | 'cableRoutes' | 'measureCalibration' | 'lvSettings' | 'exportSettings' | 'autoNumbering' | 'overlayOpacity' | 'overlayOffset'> & { projectName: string };
};

/** "M x y L x y …" → points. */
const pathPoints = (d: string) => {
  const t = d.split(/\s+/);
  const pts: { x: number; y: number }[] = [];
  for (let i = 0; i + 2 < t.length; i += 3) if (t[i] === 'M' || t[i] === 'L') pts.push({ x: +t[i + 1], y: +t[i + 2] });
  return pts;
};

export const buildPlanData = (input: {
  doc: DocumentState;
  projectName: string;
  /** Layers exported (the others are left out of the PDF and of its data). */
  layerIds: Set<string>;
  sourcePage: PDFPage;
  sourcePageNumber: number;
  pageIndex: number;
  sourceLayers: string[];
}): PlanData => {
  const { doc, layerIds, sourcePage } = input;
  const { width: pW, height: pH } = sourcePage.getSize();
  const rotation = sourcePage.getRotation().angle;
  const { vW, vH } = getVisualDimensions(pW, pH, rotation);
  const k = vW / CANVAS_BASE_WIDTH;
  const fpu = feetPerUnit(doc.measureCalibration);
  const ft = (v: number) => (fpu === null ? 0 : Math.round(v * fpu * 1000) / 1000);
  const ceiling = doc.lvSettings.ceilingHeightFt ?? null;

  const layers = doc.layers.filter(l => layerIds.has(l.id));
  const objects = doc.objects.filter(o => layerIds.has(o.layerId));
  const runs = computeCableRuns(objects, doc.cableRoutes);
  const racks = new Set(getRacks(objects).map(r => r.id));

  const devices: PlanData3dDevice[] = fpu === null ? [] : objects
    .filter(o => (o.type === 'icon' || o.type === 'image') && !o.isFill && (isCableDevice(o) || racks.has(o.id)))
    .map(o => {
      const h = racks.has(o.id) ? undefined : mountHeightIn(o);
      const inCeiling = h === MOUNT_CEILING;
      const run = runs.get(o.id);
      return {
        id: o.id,
        name: o.name ?? '',
        type: racks.has(o.id) ? 'rack' : objectTypeName(o),
        layerId: o.layerId,
        xFt: ft(o.x + o.width / 2),
        yFt: ft(o.y + o.height / 2),
        zFt: racks.has(o.id) ? 0 : inCeiling ? ceiling : h === undefined ? null : Math.round((h / 12) * 1000) / 1000,
        ceiling: inCeiling,
        rotationDeg: o.rotation || 0,
        widthFt: ft(o.width),
        depthFt: ft(o.height),
        cables: (o.cables ?? []).filter(c => c.count > 0),
        run: run ? { rackId: run.rackId, lengthFt: runFeet(run, o, doc.measureCalibration, doc.lvSettings), routed: run.routed } : null,
        ...(isCamera(o) ? { camera: cameraSpec(o) } : {}),
        ...(o.status ? { status: o.status } : {}),
        ...(o.change ? { change: o.change } : {}),
      };
    });

  const toFt = (p: { x: number; y: number }) => ({ xFt: ft(p.x), yFt: ft(p.y) });

  return {
    schema: PLAN_DATA_SCHEMA,
    version: PLAN_DATA_VERSION,
    app: { version: APP_VERSION, commit: APP_COMMIT },
    exportedAt: new Date().toISOString(),
    page: { index: input.pageIndex, sourcePageNumber: input.sourcePageNumber, widthPt: pW, heightPt: pH, rotation, crop: doc.exportSettings.crop ?? null },
    coordinates: { canvasBaseWidth: CANVAS_BASE_WIDTH, pointsPerCanvasUnit: k, feetPerCanvasUnit: fpu, viewports: readViewports(sourcePage) },
    pdfLayers: { source: input.sourceLayers, app: layers.map(l => ({ id: l.id, name: l.name, visible: l.visible })) },
    scene3d: {
      unit: 'ft',
      ceilingHeightFt: ceiling,
      rackHeightFt: doc.lvSettings.rackHeightFt ?? null,
      planWidthFt: fpu === null ? null : ft(CANVAS_BASE_WIDTH),
      planDepthFt: fpu === null ? null : ft(vH / k),
      devices,
      routes: fpu === null ? [] : doc.cableRoutes.map(r => ({ id: r.id, rackId: r.rackId ?? null, points: r.points.map(toFt) })),
      outlines: fpu === null ? [] : objects
        .filter(o => o.type === 'path' && o.pathData && o.content)
        .map(o => ({ id: o.id, kind: objectTypeName(o), layerId: o.layerId, points: pathPoints(o.pathData!).map(toFt) })),
    },
    project: {
      projectName: input.projectName,
      layers,
      objects: objects.map(sanitize),
      cableRoutes: doc.cableRoutes,
      measureCalibration: doc.measureCalibration,
      lvSettings: { ...doc.lvSettings },
      exportSettings: doc.exportSettings,
      autoNumbering: doc.autoNumbering,
      overlayOpacity: doc.overlayOpacity,
      overlayOffset: doc.overlayOffset,
    },
  };
};

/** Attaches the plan data to the PDF (shown in the viewer's attachments panel, too). */
export const attachPlanData = (pdf: PDFDocument, data: PlanData) =>
  pdf.attach(new TextEncoder().encode(JSON.stringify(data)), PLAN_DATA_FILE, {
    mimeType: 'application/json',
    description: 'PDF Blueprint Layers: plan data (layers, devices, heights, cables, 3D scene)',
    afRelationship: AFRelationship.Data,
    creationDate: new Date(),
    modificationDate: new Date(),
  });

/** The plan data attached to a PDF exported by this app, or null. */
export const readPlanData = async (bytes: ArrayBuffer | Uint8Array): Promise<PlanData | null> => {
  const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const names = pdf.catalog.lookupMaybe(PDFName.of('Names'), PDFDict)
    ?.lookupMaybe(PDFName.of('EmbeddedFiles'), PDFDict)
    ?.lookupMaybe(PDFName.of('Names'), PDFArray);
  if (!names) return null;
  for (let i = 0; i + 1 < names.size(); i += 2) {
    const name = names.lookup(i);
    const fileName = name instanceof PDFString || name instanceof PDFHexString ? name.decodeText() : '';
    if (fileName !== PLAN_DATA_FILE) continue;
    const spec = names.lookup(i + 1, PDFDict);
    const stream = spec.lookupMaybe(PDFName.of('EF'), PDFDict)?.lookup(PDFName.of('F'));
    if (!(stream instanceof PDFRawStream)) return null;
    try {
      const data = JSON.parse(new TextDecoder().decode(decodePDFRawStream(stream).decode())) as PlanData;
      return data.schema === PLAN_DATA_SCHEMA ? data : null;
    } catch {
      return null;
    }
  }
  return null;
};
