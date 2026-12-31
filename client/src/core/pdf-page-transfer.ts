import {PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFPage, PDFRef} from 'pdf-lib';

/**
 * What a cropped sheet takes over from the plan page it replaces. The crop draws part of the page,
 * scaled, on a new sheet; without this the sheet would lose the blueprint's measuring scale (AutoCAD's
 * /VP viewports with a /Measure, used by the measuring tools of Acrobat, Bluebeam…) and its
 * annotations (AutoCAD's SHX text, links).
 */

/** Old page point → new sheet point: `(p - origin) · scale + offset`, both axes alike. */
export type PageTransform = { originX: number; originY: number; scale: number; offsetX: number; offsetY: number };

const N = {
  VP: PDFName.of('VP'), BBox: PDFName.of('BBox'), Measure: PDFName.of('Measure'), Subtype: PDFName.of('Subtype'),
  RL: PDFName.of('RL'), X: PDFName.of('X'), Y: PDFName.of('Y'), C: PDFName.of('C'), Annots: PDFName.of('Annots'),
  Rect: PDFName.of('Rect'), P: PDFName.of('P'),
};

const nums = (page: PDFPage, arr: PDFArray | undefined) =>
  arr?.asArray().map(n => page.doc.context.lookup(n)).map(n => (n instanceof PDFNumber ? n.asNumber() : NaN));

/** A rectangle moved onto the sheet and clipped to it; null when nothing of it is on the sheet. */
const mapRect = (r: number[], t: PageTransform, sheetW: number, sheetH: number): number[] | null => {
  if (r.length !== 4 || r.some(Number.isNaN)) return null;
  const xs = [r[0], r[2]].map(v => (v - t.originX) * t.scale + t.offsetX).sort((a, b) => a - b);
  const ys = [r[1], r[3]].map(v => (v - t.originY) * t.scale + t.offsetY).sort((a, b) => a - b);
  const out = [Math.max(0, xs[0]), Math.max(0, ys[0]), Math.min(sheetW, xs[1]), Math.min(sheetH, ys[1])];
  return out[0] < out[2] && out[1] < out[3] ? out : null;
};

/** Copy of a number format array (/X, /Y) with its first conversion factor divided by `scale`. */
const rescaleFormats = (page: PDFPage, formats: PDFArray, scale: number): PDFArray => {
  const ctx = page.doc.context;
  return ctx.obj(formats.asArray().map((ref, i) => {
    const f = ctx.lookup(ref);
    if (!(f instanceof PDFDict)) return ref;
    const copy = f.clone(ctx);
    const c = f.lookup(N.C);
    // Only the first format converts from page units; the next ones convert between real units.
    if (i === 0 && c instanceof PDFNumber) copy.set(N.C, PDFNumber.of(c.asNumber() / scale));
    return copy;
  }));
};

/**
 * Measuring scale: each viewport of `from` that is on the sheet goes to `to`, its box moved and its
 * scale adjusted, so a distance measured on the sheet still gives the real length.
 */
export const transferViewports = (from: PDFPage, to: PDFPage, t: PageTransform) => {
  const vps = from.node.lookupMaybe(N.VP, PDFArray);
  if (!vps) return;
  const ctx = to.doc.context;
  const { width: sheetW, height: sheetH } = to.getSize();
  const out: PDFDict[] = [];
  for (const ref of vps.asArray()) {
    const vp = ctx.lookup(ref);
    if (!(vp instanceof PDFDict)) continue;
    const bbox = mapRect(nums(from, vp.lookupMaybe(N.BBox, PDFArray)) ?? [], t, sheetW, sheetH);
    if (!bbox) continue;
    const copy = vp.clone(ctx);
    copy.set(N.BBox, ctx.obj(bbox));
    const measure = vp.lookupMaybe(N.Measure, PDFDict);
    if (measure) {
      // Only rectilinear measures scale this way (geospatial ones are dropped).
      if (measure.get(N.Subtype) !== N.RL) copy.delete(N.Measure);
      else {
        const m = measure.clone(ctx);
        for (const axis of [N.X, N.Y]) {
          const formats = measure.lookupMaybe(axis, PDFArray);
          if (formats) m.set(axis, rescaleFormats(from, formats, t.scale));
        }
        copy.set(N.Measure, m);
      }
    }
    out.push(copy);
  }
  if (out.length) to.node.set(N.VP, ctx.obj(out));
};

/**
 * Embeds the overlay's page `pageNumber` (its last page when it is shorter) into `target`. Throws for an
 * encrypted overlay: pdf-lib cannot decrypt it, so its page would come out blank or garbled.
 */
export const embedOverlayPage = async (target: PDFDocument, overlay: ArrayBuffer | Uint8Array, pageNumber: number) => {
  const pages = (await PDFDocument.load(overlay)).getPages();
  const source = pages[Math.min(pageNumber, pages.length) - 1];
  const embeddedPage = await target.embedPage(source);
  await embeddedPage.embed();
  return { embeddedPage, rotation: source.getRotation().angle };
};

/** Annotations whose whole geometry is their /Rect (others would land in the wrong place). */
const RECT_ONLY = new Set(['/Square', '/Circle', '/Link', '/Text']);

/** Annotations of `from` that are on the sheet move to `to`, their rectangles moved and scaled. */
export const transferAnnotations = (from: PDFPage, to: PDFPage, t: PageTransform) => {
  const annots = from.node.lookupMaybe(N.Annots, PDFArray);
  if (!annots) return;
  const ctx = to.doc.context;
  const { width: sheetW, height: sheetH } = to.getSize();
  for (const ref of annots.asArray()) {
    const a = ctx.lookup(ref);
    if (!(a instanceof PDFDict) || !RECT_ONLY.has(String(a.get(N.Subtype)))) continue;
    const rect = mapRect(nums(from, a.lookupMaybe(N.Rect, PDFArray)) ?? [], t, sheetW, sheetH);
    if (!rect) continue;
    a.set(N.Rect, ctx.obj(rect));
    a.set(N.P, to.ref);
    to.node.addAnnot(ref instanceof PDFRef ? ref : ctx.register(a));
  }
};
