import assert from 'node:assert/strict';
import {test} from 'node:test';
import {decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, StandardFonts} from 'pdf-lib';
import {DEFAULT_LV_SETTINGS, RACK_ICON} from '../client/src/core/lv-icons';
import {appendLvPages} from '../client/src/core/pdf-lv-export';
import {embedOverlayPage} from '../client/src/core/pdf-page-transfer';
import {createLayerSet} from '../client/src/core/pdf-layers';
import {attachPlanData, buildPlanData, PLAN_DATA_FILE, readPlanData} from '../client/src/core/pdf-plan-data';
import type {DocumentState, EditorObject} from '../client/src/lib/types';

const name = PDFName.of;

test('visible and hidden layers override a blueprint with BaseState OFF', async () => {
  const pdf = await PDFDocument.create();
  const config = pdf.context.obj({BaseState: 'OFF'});
  pdf.catalog.set(name('OCProperties'), pdf.context.obj({D: config}));
  const layers = createLayerSet(pdf, 'Plan');
  const visible = layers.add('a', 'Devices', {kind: 'layer', visible: true});
  const hidden = layers.add('b', 'Other', {kind: 'layer', visible: false});
  layers.finish();
  assert.deepEqual(config.lookup(name('ON'), PDFArray).asArray(), [visible]);
  assert.deepEqual(config.lookup(name('OFF'), PDFArray).asArray(), [hidden]);
});

test('project data excludes field notes and library URLs without changing the project', async () => {
  const pdf = await PDFDocument.create();
  const doc: DocumentState = {
    projectId: null, pdfFileId: null, pdfFile: null, pdfCanvasHeight: 600,
    overlayPdfFileId: null, overlayPdfFile: null, overlayOpacity: 1, overlayOffset: {x: 0, y: 0},
    autoNumbering: {enabled: false, prefix: '', counter: 1, template: null},
    layers: [{id: 'l', name: 'Devices', visible: true, locked: false, order: 0, opacity: 1}],
    clipboardObjects: [], customIcons: [], cableRoutes: [], exportSettings: {labelFontSize: 1}, measureCalibration: null,
    lvSettings: {...DEFAULT_LV_SETTINGS, cableDefaults: {'/api/icons/private': []}},
    objects: [{
      id: 'a', type: 'icon', layerId: 'l', x: 0, y: 0, width: 10, height: 10,
      content: 'rfid-antenna', notes: 'private', changeNote: 'private', issueDescription: 'private',
      jumpers: [{id: 'j', toId: 'b', cables: [{type: 'HDMI', count: 1}], label: 'TV', issueDescription: 'private', statusUpdatedBy: 'private'}],
    }],
  };
  const data = buildPlanData({
    doc, sourcePage: pdf.addPage(), sourcePageNumber: 1, pageIndex: 0, projectName: 'Plan', sourceLayers: [],
  });
  assert.doesNotMatch(JSON.stringify(data), /private/);
  assert.equal(data.project.objects[0].content, 'rfid-antenna');
  assert.equal(data.project.objects[0].jumpers?.[0].label, 'TV');
  assert.equal(doc.objects[0].notes, 'private');
  assert.equal(doc.objects[0].jumpers?.[0].issueDescription, 'private');
  assert.deepEqual(data.scene3d.devices, []);
});

test('re-export replaces duplicate plan files and removes their bytes even when opting out', async () => {
  const original = await PDFDocument.create();
  original.addPage();
  await original.attach(Buffer.from('keep'), 'other.txt');
  for (const version of [1, 2]) {
    await original.attach(Buffer.from(JSON.stringify({schema: 'pdf-blueprint-layers/plan', version})), PLAN_DATA_FILE);
  }
  const bytes = await original.save();
  const latest = await readPlanData(bytes);
  assert.ok(latest);
  assert.equal(latest.version, 2);
  const pdf = await PDFDocument.load(bytes);
  await attachPlanData(pdf, {...latest, version: 3});
  const updated = await pdf.save();
  assert.equal((await readPlanData(updated))?.version, 3);
  assert.equal(pdf.catalog.lookup(name('AF'), PDFArray).size(), 2);

  const clean = await PDFDocument.load(updated);
  await attachPlanData(clean, null);
  const result = await clean.save();
  assert.equal(await readPlanData(result), null);
  const names = clean.catalog.lookup(name('Names'), PDFDict).lookup(name('EmbeddedFiles'), PDFDict)
    .lookup(name('Names'), PDFArray);
  assert.equal(names.size(), 2);
  const associated = clean.catalog.lookup(name('AF'), PDFArray);
  assert.equal(associated.size(), 1);
  assert.equal(names.get(1), associated.get(0));
  const streams = clean.context.enumerateIndirectObjects().filter(([, obj]) =>
    obj instanceof PDFRawStream && obj.dict.get(name('Type')) === name('EmbeddedFile'));
  assert.equal(streams.length, 1);
});

/** Every text drawn on the pages of a saved PDF, in order. */
const drawnTexts = async (pdf: PDFDocument) => {
  const saved = await PDFDocument.load(await pdf.save());
  return saved.context.enumerateIndirectObjects().flatMap(([, obj]) => {
    if (!(obj instanceof PDFRawStream) || obj.dict.has(name('Type'))) return [];
    const ops = Buffer.from(decodePDFRawStream(obj).decode()).toString('latin1');
    return Array.from(ops.matchAll(/<([0-9A-F]*)> Tj/gi), m => Buffer.from(m[1], 'hex').toString('latin1'));
  });
};

// 10 canvas units = 1 ft. The device is 5 ft from IDF-A (hidden layer) and 95 ft from IDF-B.
const box = {y: 0, width: 10, height: 10, type: 'icon' as const};
const plan: EditorObject[] = [
  {...box, id: 'a', name: 'IDF-A', content: RACK_ICON, layerId: 'hidden', x: 0},
  {...box, id: 'b', name: 'IDF-B', content: RACK_ICON, layerId: 'shown', x: 1000},
  {...box, id: 'd', name: 'AP-SHOWN', content: 'rfid-antenna', layerId: 'shown', x: 50, cables: [{type: 'CAT6', count: 1}],
    jumpers: [{id: 'j', toId: 'h', cables: [{type: 'HDMI', count: 1}]}]},
  {...box, id: 'h', name: 'AP-HIDDEN', content: 'rfid-antenna', layerId: 'hidden', x: 70, cables: [{type: 'CAT6', count: 1}]},
];
const calibration = {x1: 0, y1: 0, x2: 10, y2: 0, feet: 1};
const shown = (o: EditorObject) => o.layerId === 'shown';

test('cable summary keeps the run to a rack on a hidden layer and lists only exported devices', async () => {
  const pdf = await PDFDocument.create();
  const fonts = {regular: await pdf.embedFont(StandardFonts.Helvetica), bold: await pdf.embedFont(StandardFonts.HelveticaBold)};
  appendLvPages(pdf, fonts, {
    projectName: 'Plan', objects: plan, include: shown, routes: [], calibration, settings: DEFAULT_LV_SETTINGS, customIcons: [],
  });
  const texts = await drawnTexts(pdf);
  const row = texts.slice(texts.indexOf('AP-SHOWN'));
  assert.ok(texts.includes('AP-SHOWN'));
  assert.equal(row.find(t => t.startsWith('IDF-')), 'IDF-A');
  // 5 ft run + 10 ft service loop + 15 ft device slack.
  assert.equal(row.find(t => / ft est\.$/.test(t)), '30 ft est.');
  assert.ok(!texts.some(t => t.includes('AP-HIDDEN')));
  assert.ok(!texts.some(t => t.startsWith('JUMPERS')));
});

test('project data keeps the run to a rack that is not exported', async () => {
  const pdf = await PDFDocument.create();
  const doc = {
    layers: [], objects: plan.filter(shown), cableRoutes: [], measureCalibration: calibration, lvSettings: DEFAULT_LV_SETTINGS,
    exportSettings: {labelFontSize: 1},
  } as unknown as DocumentState;
  const data = buildPlanData({
    doc, allObjects: plan, sourcePage: pdf.addPage(), sourcePageNumber: 1, pageIndex: 0, projectName: 'Plan', sourceLayers: [],
  });
  assert.deepEqual(data.scene3d.devices.map(d => d.id), ['b', 'd']);
  assert.deepEqual(data.scene3d.devices[1].run, {rackId: 'a', lengthFt: 30, routed: false});
});

test('overlay: uses its last page when shorter, refuses an encrypted file', async () => {
  const overlay = await PDFDocument.create();
  overlay.addPage([100, 200]).drawText('x');
  const target = await PDFDocument.create();
  assert.equal((await embedOverlayPage(target, await overlay.save(), 3)).embeddedPage.width, 100);
  overlay.context.trailerInfo.Encrypt = overlay.context.register(overlay.context.obj({Filter: 'Standard', V: 1, R: 2}));
  await assert.rejects(embedOverlayPage(target, await overlay.save({useObjectStreams: false}), 1), /encrypted/);
});
