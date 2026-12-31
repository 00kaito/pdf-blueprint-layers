import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFOperator, PDFOperatorNames, PDFPage, PDFRef, PDFStream, PDFString,
} from 'pdf-lib';

/**
 * PDF layers (optional content groups, "OCG") in the exported plan. The blueprint's own layers (from
 * AutoCAD and the like) stay as they are; the app's layers are added next to them, each drawn object
 * wrapped in its layer, so a PDF viewer can switch them on and off.
 */

/** Marks the app's own OCGs (custom key), so a later import can tell them from the blueprint's. */
export const PBL_KIND = PDFName.of('PBL_Kind');
export const PBL_ID = PDFName.of('PBL_Id');

const N = {
  OCProperties: PDFName.of('OCProperties'), OCGs: PDFName.of('OCGs'), D: PDFName.of('D'), Order: PDFName.of('Order'),
  ON: PDFName.of('ON'), OFF: PDFName.of('OFF'), Properties: PDFName.of('Properties'), Resources: PDFName.of('Resources'), XObject: PDFName.of('XObject'),
  Type: PDFName.of('Type'), OCG: PDFName.of('OCG'), Name: PDFName.of('Name'),
};

const arrayIn = (doc: PDFDocument, dict: PDFDict, key: PDFName): PDFArray => {
  const found = dict.lookupMaybe(key, PDFArray);
  if (found) return found;
  const arr = doc.context.obj([]);
  dict.set(key, arr);
  return arr;
};

/** The document's /OCProperties, created when the blueprint had no layers. */
const ocProperties = (doc: PDFDocument) => {
  let ocp = doc.catalog.lookupMaybe(N.OCProperties, PDFDict);
  if (!ocp) {
    ocp = doc.context.obj({});
    doc.catalog.set(N.OCProperties, ocp);
  }
  let d = ocp.lookupMaybe(N.D, PDFDict);
  if (!d) {
    d = doc.context.obj({});
    ocp.set(N.D, d);
  }
  return { ocgs: arrayIn(doc, ocp, N.OCGs), order: arrayIn(doc, d, N.Order), on: arrayIn(doc, d, N.ON), off: arrayIn(doc, d, N.OFF) };
};

const isOcg = (doc: PDFDocument, ref: unknown): ref is PDFRef => {
  if (!(ref instanceof PDFRef)) return false;
  const d = doc.context.lookup(ref);
  return d instanceof PDFDict && d.get(N.Type) === N.OCG;
};

export type PdfLayerSet = {
  /** Creates a layer (once per `id`); returns its OCG. */
  add: (id: string, name: string, opts: { visible: boolean; kind: string }) => PDFRef;
  /** Draws `fn`'s output on `page` inside the layer `id` (unknown id: drawn without a layer). */
  wrap: <T>(page: PDFPage, id: string, fn: () => T) => T;
  /** Opens the layer `id` on `page` (pair with `end`; nothing else may draw meanwhile). */
  begin: (page: PDFPage, id: string) => void;
  end: (page: PDFPage, id: string) => void;
  /** Puts the added layers into the viewer's layer list as one group named `groupTitle` (after the blueprint's own). */
  finish: () => void;
};

/** Key of `ocg` in the page's /Properties, added when missing. */
const propertyKey = (doc: PDFDocument, page: PDFPage, ocg: PDFRef): PDFName => {
  const res = page.node.Resources() ?? (() => {
    const r = doc.context.obj({});
    page.node.set(N.Resources, r);
    return r;
  })();
  let props = res.lookupMaybe(N.Properties, PDFDict);
  if (!props) {
    props = doc.context.obj({});
    res.set(N.Properties, props);
  }
  // The OCG number gives repeat draws a stable key without scanning all page properties.
  let i = ocg.objectNumber;
  let key = PDFName.of(`pbl${i}`);
  while (props.has(key) && props.get(key) !== ocg) key = PDFName.of(`pbl${++i}`);
  if (!props.has(key)) props.set(key, ocg);
  return key;
};

export const createLayerSet = (doc: PDFDocument, groupTitle: string): PdfLayerSet => {
  const { ocgs, order, on, off } = ocProperties(doc);
  const byId = new Map<string, PDFRef>();
  const added: PDFRef[] = [];

  const begin = (page: PDFPage, ocg: PDFRef) =>
    page.pushOperators(PDFOperator.of(PDFOperatorNames.BeginMarkedContentSequence, [PDFName.of('OC'), propertyKey(doc, page, ocg)]));
  const end = (page: PDFPage) => page.pushOperators(PDFOperator.of(PDFOperatorNames.EndMarkedContent));

  return {
    add: (id, name, { visible, kind }) => {
      const existing = byId.get(id);
      if (existing) return existing;
      const ref = doc.context.register(doc.context.obj({
        Type: 'OCG',
        Name: PDFHexString.fromText(name),
        Intent: ['View', 'Design'],
        PBL_Kind: PDFHexString.fromText(kind),
        PBL_Id: PDFHexString.fromText(id),
      }));
      ocgs.push(ref);
      // Explicit ON also works when the blueprint uses /BaseState /OFF.
      (visible ? on : off).push(ref);
      byId.set(id, ref);
      added.push(ref);
      return ref;
    },
    wrap: (page, id, fn) => {
      const ocg = byId.get(id);
      if (!ocg) return fn();
      begin(page, ocg);
      try { return fn(); } finally { end(page); }
    },
    begin: (page, id) => {
      const ocg = byId.get(id);
      if (ocg) begin(page, ocg);
    },
    end: (page, id) => {
      if (byId.has(id)) end(page);
    },
    finish: () => {
      if (added.length) order.push(doc.context.obj([PDFHexString.fromText(groupTitle), ...added]));
    },
  };
};

/** Every OCG used in `resources`, its form XObjects included (embedded pages). */
const collectOcgs = (doc: PDFDocument, resources: PDFDict | undefined, found: Set<PDFRef>, seen: Set<PDFDict>) => {
  if (!resources || seen.has(resources)) return;
  seen.add(resources);
  const props = resources.lookupMaybe(N.Properties, PDFDict);
  props?.entries().forEach(([, v]) => { if (isOcg(doc, v)) found.add(v); });
  const xobjects = resources.lookupMaybe(N.XObject, PDFDict);
  xobjects?.entries().forEach(([, v]) => {
    const x = doc.context.lookup(v);
    if (x instanceof PDFStream) collectOcgs(doc, x.dict.lookupMaybe(N.Resources, PDFDict), found, seen);
  });
};

/**
 * Lists the layers of an embedded page (the overlay blueprint) in the viewer's layer list, under
 * `parent` (the layer the whole embedded page is drawn in). Without this its own layers would still
 * work but nobody could switch them, since the overlay's /OCProperties is not copied with it.
 */
export const registerEmbeddedLayers = (doc: PDFDocument, xobjectRef: PDFRef, parent: PDFRef, label: string) => {
  const x = doc.context.lookup(xobjectRef);
  if (!(x instanceof PDFStream)) return;
  const found = new Set<PDFRef>();
  collectOcgs(doc, x.dict.lookupMaybe(N.Resources, PDFDict), found, new Set());
  if (!found.size) return;
  const { ocgs, order } = ocProperties(doc);
  const known = new Set(ocgs.asArray());
  found.forEach(ref => { if (!known.has(ref)) ocgs.push(ref); });
  // In /Order an array right after an OCG lists that OCG's children. It gets a label: pdf.js (the
  // browsers' viewer) skips unlabelled lists and would show these layers loose at the end.
  const arr = order.asArray();
  const at = arr.indexOf(parent);
  const children = doc.context.obj([PDFHexString.fromText(label), ...Array.from(found)]);
  if (at >= 0) order.insert(at + 1, children);
  else {
    // The parent sits inside the app's group (the last entry).
    const group = order.lookup(order.size() - 1);
    if (group instanceof PDFArray) {
      const i = group.asArray().indexOf(parent);
      if (i >= 0) group.insert(i + 1, children);
    }
  }
};

/** Names of the document's layers that do not come from this app (the blueprint's own). */
export const sourceLayerNames = (doc: PDFDocument): string[] => {
  const ocp = doc.catalog.lookupMaybe(N.OCProperties, PDFDict);
  const ocgs = ocp?.lookupMaybe(N.OCGs, PDFArray);
  if (!ocgs) return [];
  return ocgs.asArray().flatMap(r => {
    const d = doc.context.lookup(r);
    if (!(d instanceof PDFDict) || d.has(PBL_KIND)) return [];
    const name = d.lookup(N.Name);
    return name instanceof PDFHexString || name instanceof PDFString ? [name.decodeText()] : [];
  });
};
