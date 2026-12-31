import {AFRelationship, decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFPage, PDFRawStream, PDFRef, PDFString} from 'pdf-lib';
import type {DocumentState, EditorObject, ExportCrop} from '@/lib/types';
import {CANVAS_BASE_WIDTH} from './constants';
import {feetPerUnit} from './measure';
import {MOUNT_CEILING, mountHeightIn, objectTypeName} from './lv-icons';
import {cameraSpec, isCamera, pathPoints} from './camera-coverage';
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
const PRIVATE_FIELDS = ['photos', 'photoBy', 'comments', 'notes', 'issueDescription', 'changeNote', 'techRequest', 'requestResult', 'editedBy', 'statusUpdatedBy', 'changeUpdatedBy'] as const;

/** Object content the PDF can carry: icon keys and inline images; links to the server are dropped. */
const portableContent = (c: string | undefined) => (c && /^(blob:|\/api\/|https?:)/.test(c) ? undefined : c);

const sanitize = (o: EditorObject): EditorObject => {
  const copy: EditorObject = { ...o, content: o.type === 'image' ? portableContent(o.content) : o.content };
  for (const f of PRIVATE_FIELDS) delete (copy as Record<string, unknown>)[f];
  // Jumpers carry their own issue text and author.
  if (o.jumpers) copy.jumpers = o.jumpers.map(({ issueDescription: _issue, statusUpdatedBy: _by, ...jumper }) => jumper);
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

export const buildPlanData = (input: {
  /** Only the layers and objects selected for this export. */
  doc: DocumentState;
  /** The whole plan, for the cable runs: a device may home-run to a rack that is not exported. */
  allObjects?: EditorObject[];
  projectName: string;
  sourcePage: PDFPage;
  sourcePageNumber: number;
  pageIndex: number;
  sourceLayers: string[];
}): PlanData => {
  const { doc, sourcePage } = input;
  const { width: pW, height: pH } = sourcePage.getSize();
  const rotation = sourcePage.getRotation().angle;
  const { vW, vH } = getVisualDimensions(pW, pH, rotation);
  const k = vW / CANVAS_BASE_WIDTH;
  const fpu = feetPerUnit(doc.measureCalibration);
  const ft = (v: number) => (fpu === null ? 0 : Math.round(v * fpu * 1000) / 1000);
  const ceiling = doc.lvSettings.ceilingHeightFt ?? null;

  const { layers, objects } = doc;
  const runs = fpu === null ? null : computeCableRuns(input.allObjects ?? objects, doc.cableRoutes);
  const racks = new Set(getRacks(objects).map(r => r.id));

  const devices: PlanData3dDevice[] = fpu === null ? [] : objects
    .filter(o => (o.type === 'icon' || o.type === 'image') && !o.isFill && (isCableDevice(o) || racks.has(o.id)))
    .map(o => {
      const h = racks.has(o.id) ? undefined : mountHeightIn(o);
      const inCeiling = h === MOUNT_CEILING;
      const run = runs?.get(o.id);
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
      lvSettings: {
        ...doc.lvSettings,
        cableDefaults: Object.fromEntries(Object.entries(doc.lvSettings.cableDefaults).filter(([key]) => portableContent(key))),
      },
      exportSettings: doc.exportSettings,
      autoNumbering: doc.autoNumbering,
      overlayOpacity: doc.overlayOpacity,
      overlayOffset: doc.overlayOffset,
    },
  };
};

const attachmentNames = (pdf: PDFDocument) => pdf.catalog.lookupMaybe(PDFName.of('Names'), PDFDict)
  ?.lookupMaybe(PDFName.of('EmbeddedFiles'), PDFDict)
  ?.lookupMaybe(PDFName.of('Names'), PDFArray);

const isPlanFile = (name: unknown) =>
  (name instanceof PDFString || name instanceof PDFHexString) && name.decodeText() === PLAN_DATA_FILE;

/** Replace all previous copies of our attachment, or remove them for a drawing-only export. */
export const attachPlanData = async (pdf: PDFDocument, data: PlanData | null) => {
  const names = attachmentNames(pdf);
  if (names) {
    const associated = pdf.catalog.lookupMaybe(PDFName.of('AF'), PDFArray);
    for (let i = names.size() - 2; i >= 0; i -= 2) {
      if (!isPlanFile(names.lookup(i))) continue;
      const ref = names.get(i + 1);
      const spec = names.lookup(i + 1);
      names.remove(i + 1);
      names.remove(i);
      if (associated) {
        for (let j = associated.size() - 1; j >= 0; j--) {
          if (associated.get(j) === ref) associated.remove(j);
        }
      }
      // pdf-lib also writes orphaned objects. Remove the old JSON bytes, not just the index entry.
      if (spec instanceof PDFDict && spec.get(PDFName.of('Type')) === PDFName.of('Filespec')) {
        const stream = spec.lookupMaybe(PDFName.of('EF'), PDFDict)?.get(PDFName.of('F'));
        if (stream instanceof PDFRef && pdf.context.lookup(stream) instanceof PDFRawStream) pdf.context.delete(stream);
        if (ref instanceof PDFRef) pdf.context.delete(ref);
      }
    }
  }
  if (!data) return;
  await pdf.attach(new TextEncoder().encode(JSON.stringify(data)), PLAN_DATA_FILE, {
    mimeType: 'application/json',
    description: 'PDF Blueprint Layers: plan data (layers, devices, heights, cables, 3D scene)',
    afRelationship: AFRelationship.Data,
    creationDate: new Date(),
    modificationDate: new Date(),
  });
};

/** The plan data attached to a PDF exported by this app, or null. */
export const readPlanData = async (bytes: ArrayBuffer | Uint8Array): Promise<PlanData | null> => {
  const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const names = attachmentNames(pdf);
  if (!names) return null;
  // Older exports could append multiple versions. Prefer the last one.
  for (let i = names.size() - 2; i >= 0; i -= 2) {
    if (!isPlanFile(names.lookup(i))) continue;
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
