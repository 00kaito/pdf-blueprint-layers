import {useCallback} from 'react';
import {useDocument, useUI} from '@/lib/editor-context';
import {saveAs} from 'file-saver';
import JSZip from 'jszip';
import {
    degrees,
    LineCapStyle,
    PDFDocument,
    PDFPage,
    PDFRef,
    PDFName,
    PDFStream,
    popGraphicsState,
    pushGraphicsState,
    setGraphicsState,
    rotateDegrees,
    StandardFonts,
    translate
} from 'pdf-lib';
import {getPhysicalCoords, getVisualDimensions, hexToRgb} from '@/core/pdf-math';
import {svgToPng} from '@/core/svg-utils';
import {tintImage} from '@/core/flood-fill';
import {buildIconPath} from '@/core/icon-shapes';
import {LV_ICON_GRID, LV_ICONS, objectLabel} from '@/core/lv-icons';
import {DEFAULT_LABEL_POSITION, getLabelAnchor, getLeaderLine} from '@/core/label-position';
import {CANVAS_BASE_WIDTH} from '@/core/constants';
import {useProjectList} from '@/hooks/useProjects';
import {
  appendLvPages, drawCableRoutes, drawJumpers, drawCameraCoverage, drawObjectLvMarks, idfColorResolver, lvIconOpacity, makePlanPainter, pdfSafeText,
} from '@/core/pdf-lv-export';
import {feetPerUnit} from '@/core/measure';
import {BLINDSPOT_COLOR, BLINDSPOT_ICON, isCoverageArea} from '@/core/camera-coverage';
import {paperSizePt} from '@/core/paper';
import type {ExportCrop} from '@/lib/types';
import {useCurrentUser} from '@/hooks/useAuth';
import {useManualSave} from '@/hooks/useManualSave';
import {createLayerSet, registerEmbeddedLayers, sourceLayerNames} from '@/core/pdf-layers';
import {attachPlanData, buildPlanData} from '@/core/pdf-plan-data';
import {transferAnnotations, transferViewports} from '@/core/pdf-page-transfer';

/** PDF layer ids of the plan's extras (app layers use their own ids). */
const OVERLAY_LAYER = 'pbl:overlay';
const COVERAGE_LAYER = 'pbl:coverage';
const ROUTES_LAYER = 'pbl:cable-routes';
const JUMPERS_LAYER = 'pbl:jumpers';

const toSafeFileName = (name: string) =>
  name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\.(pdf|zip)$/i, '').trim();

/**
 * Replaces the finished plan page with a sheet of the crop's paper showing only the cropped area,
 * scaled to fill it (still vector). The sheet keeps the page's rotation, so it reads the same way.
 */
const cropPageToPaper = async (pdfDoc: PDFDocument, pageIndex: number, crop: ExportCrop) => {
  const page = pdfDoc.getPage(pageIndex);
  const { width: pW, height: pH } = page.getSize();
  const rotation = page.getRotation().angle;
  const k = getVisualDimensions(pW, pH, rotation).vW / CANVAS_BASE_WIDTH;
  const { x, y, width, height } = crop.rect;
  const a = getPhysicalCoords(x * k, y * k, pW, pH, rotation);
  const b = getPhysicalCoords((x + width) * k, (y + height) * k, pW, pH, rotation);
  const box = {
    left: Math.max(0, Math.min(a.x, b.x)), right: Math.min(pW, Math.max(a.x, b.x)),
    bottom: Math.max(0, Math.min(a.y, b.y)), top: Math.min(pH, Math.max(a.y, b.y)),
  };
  const embedded = await pdfDoc.embedPage(page, box);
  await embedded.embed();

  const paper = paperSizePt(crop.paper, crop.orientation);
  const sideways = rotation === 90 || rotation === 270;
  const sheetW = sideways ? paper.height : paper.width;
  const sheetH = sideways ? paper.width : paper.height;
  const s = Math.min(sheetW / embedded.width, sheetH / embedded.height);
  const sheet = pdfDoc.insertPage(pageIndex, [sheetW, sheetH]);
  sheet.setRotation(degrees(rotation));
  const offsetX = (sheetW - embedded.width * s) / 2;
  const offsetY = (sheetH - embedded.height * s) / 2;
  sheet.drawPage(embedded, { x: offsetX, y: offsetY, width: embedded.width * s, height: embedded.height * s });
  // The blueprint's measuring scale and annotations, moved and scaled with the drawing.
  const transform = { originX: box.left, originY: box.bottom, scale: s, offsetX, offsetY };
  transferViewports(page, sheet, transform);
  transferAnnotations(page, sheet, transform);
  pdfDoc.removePage(pageIndex + 1);
};

/** Camera blindspot, as on screen: see-through box with a border and 45° hatching (local coords, origin bottom-left). */
const drawBlindspot = (page: PDFPage, w: number, h: number, color: string, opacity: number, k: number) => {
  const c = hexToRgb(color);
  page.drawRectangle({ x: 0, y: 0, width: w, height: h, color: c, opacity: 0.15 * opacity, borderColor: c, borderWidth: 1.5 * k, borderOpacity: opacity });
  const step = 7 * k;
  for (let d = step; d < w + h; d += step) {
    // Line x + y = d inside the box (the screen's 45° hatching, with y up).
    const start = { x: Math.max(0, d - h), y: Math.min(h, d) };
    const end = { x: Math.min(w, d), y: Math.max(0, d - w) };
    page.drawLine({ start, end, thickness: 0.75 * k, color: c, opacity: 0.6 * opacity });
  }
};

export const useExport = () => {
  const { state: docState } = useDocument();
  const { state: uiState } = useUI();
  const { data: projects } = useProjectList();

  const { data: user } = useCurrentUser();
  const { handleSave } = useManualSave();

  /**
   * Project ZIP. A saved project is exported by the server, complete: plan, PDFs, photos as files,
   * icon library, name, owner / shares and authors — one import (here or on another server) restores
   * it as it was. Unsaved local work falls back to the in-browser bundle below.
   */
  const handleExportProject = useCallback(async () => {
    if (docState.projectId) {
      // Latest edits first, so the server exports what is on screen (a technician's changes are already there).
      if (user && user.role !== 'TECH') await handleSave(true);
      const a = document.createElement('a');
      a.href = `/api/projects/${docState.projectId}/export`;
      a.download = '';
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }

    const zip = new JSZip();
    
    // Cache to prevent duplicate files for the same asset content
    const assetCache = new Map<string, string>();

    // Helper to convert blob: or data: URL to embedded data URL
    const toDataUrl = async (content: string) => {
        if (!content) return content;
        
        // If we've already processed this exact URL, reuse the data URL
        if (assetCache.has(content)) {
            return assetCache.get(content)!;
        }

        if (content.startsWith('blob:') || content.startsWith('/api/files/')) {
            try {
                const response = await fetch(content);
                const blob = await response.blob();
                return new Promise<string>((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onloadend = () => {
                        const result = reader.result as string;
                        assetCache.set(content, result);
                        resolve(result);
                    };
                    reader.onerror = reject;
                    reader.readAsDataURL(blob);
                });
            } catch (e) {
                console.error("Failed to fetch content", e);
                return content;
            }
        }

        return content;
    };

    // Process images in objects
    const finalObjects = await Promise.all(docState.objects.map(async obj => {
        let updatedObj = { ...obj };
        
        if (obj.type === 'image' && obj.content) {
            updatedObj.content = await toDataUrl(obj.content);
        } else if (obj.type === 'icon' && obj.content && (obj.content.startsWith('data:') || obj.content.startsWith('blob:'))) {
            updatedObj.content = await toDataUrl(obj.content);
        }
        
        if (obj.photos && obj.photos.length > 0) {
            updatedObj.photos = await Promise.all(obj.photos.map(photo => toDataUrl(photo)));
        }
        
        return updatedObj;
    }));

    // Process custom icons
    const finalCustomIcons = await Promise.all(docState.customIcons.map(async icon => {
        if (icon.url) {
            return {
                ...icon,
                url: await toDataUrl(icon.url)
            };
        }
        return icon;
    }));

    const projectData = JSON.stringify({
      projectName: docState.pdfFile?.name?.replace(/\.pdf$/i, '') || undefined,
      layers: docState.layers,
      objects: finalObjects,
      customIcons: finalCustomIcons,
      exportSettings: docState.exportSettings,
      autoNumbering: docState.autoNumbering,
      overlayOpacity: docState.overlayOpacity,
      overlayOffset: docState.overlayOffset,
      measureCalibration: docState.measureCalibration,
      lvSettings: docState.lvSettings,
      cableRoutes: docState.cableRoutes,
    }, null, 2);

    zip.file('project.json', projectData);

    if (docState.pdfFile) {
        zip.file('document.pdf', docState.pdfFile);
    }

    if (docState.overlayPdfFile) {
        zip.file('overlay.pdf', docState.overlayPdfFile);
    }

    const content = await zip.generateAsync({ type: 'blob' });
    const projectName = projects?.find(p => p.id === docState.projectId)?.name || docState.pdfFile?.name || '';
    saveAs(content, `${toSafeFileName(projectName) || 'project-bundle'}.zip`);
  }, [docState, projects, user, handleSave]);

  /** Project name — the default name of the exported PDF. */
  const projectName = toSafeFileName(projects?.find(p => p.id === docState.projectId)?.name || docState.pdfFile?.name || '');

  /** Exports the current page; `fileName` (without .pdf) defaults to the project name. */
  const handleFlattenAndDownload = useCallback(async (fileName?: string) => {
    if (!docState.pdfFile) return;

    const arrayBuffer = await docState.pdfFile.arrayBuffer();
    const pdfDoc = await PDFDocument.load(arrayBuffer);
    const pages = pdfDoc.getPages();
    const page = pages[uiState.currentPage - 1];
    
    const { width: pW, height: pH } = page.getSize();
    const pageRotation = page.getRotation().angle;
    
    const { vW } = getVisualDimensions(pW, pH, pageRotation);
    const helveticaFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const helveticaBoldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

    const layerOrderById = Object.fromEntries(docState.layers.map(l => [l.id, l.order]));
    const sortedObjects = [...docState.objects].sort((a, b) =>
      (layerOrderById[a.layerId] ?? 0) - (layerOrderById[b.layerId] ?? 0)
    );

    // PDF layers: the blueprint's own stay; each app layer (and the overlay, coverage, routes,
    // jumpers) becomes one more, so they can be switched in any PDF viewer.
    const sourceLayers = sourceLayerNames(pdfDoc);
    const visibleLayerIds = new Set(docState.layers.filter(l => l.visible).map(l => l.id));
    const exportedLayers = docState.layers.filter(l => l.visible || docState.exportSettings.includeHiddenLayers);
    const exportedLayerIds = new Set(exportedLayers.map(l => l.id));
    const pdfLayers = createLayerSet(pdfDoc, 'PDF Blueprint Layers');
    const overlayOcg = docState.overlayPdfFile
      ? pdfLayers.add(OVERLAY_LAYER, `Overlay: ${docState.overlayPdfFile.name}`, { visible: true, kind: 'overlay' })
      : null;
    for (const l of [...exportedLayers].sort((a, b) => b.order - a.order)) {
      pdfLayers.add(l.id, l.name, { visible: l.visible, kind: 'layer' });
    }
    pdfLayers.add(COVERAGE_LAYER, 'Camera coverage', { visible: uiState.showCameraCoverage, kind: 'coverage' });
    pdfLayers.add(ROUTES_LAYER, 'Cable routes', { visible: uiState.showCableRoutes, kind: 'cable-routes' });
    pdfLayers.add(JUMPERS_LAYER, 'Jumpers', { visible: uiState.showJumpers, kind: 'jumpers' });
    let overlayRef: PDFRef | null = null;

    // Overlay PDF Pass: Draw the overlay if one exists
    if (docState.overlayPdfFile) {
       try {
          const overlayBuffer = await docState.overlayPdfFile.arrayBuffer();
          // Embed the page matching the current view (or the first page if overlay is shorter)
          const tempDoc = await PDFDocument.load(overlayBuffer, { ignoreEncryption: true });
          const overlayPageCount = tempDoc.getPageCount();
          const pageIndex = Math.min(uiState.currentPage - 1, overlayPageCount - 1);
          
          const overlaySourcePage = tempDoc.getPages()[pageIndex];
          const overlayRotation = overlaySourcePage.getRotation().angle;
          const isOverlayRotated = overlayRotation === 90 || overlayRotation === 270;
          
          const [embeddedPage] = await pdfDoc.embedPdf(overlayBuffer, [pageIndex]);
          // drawPage({ opacity }) only sets the fill alpha (ca), so the blueprint's lines (stroke
          // alpha, CA) stayed opaque, and the overlay's own graphics states could override it anyway.
          // Making the embedded page a transparency group lets one alpha apply to it as a whole.
          await embeddedPage.embed();
          const overlayXObject = pdfDoc.context.lookup(embeddedPage.ref);
          if (overlayXObject instanceof PDFStream) {
            overlayXObject.dict.set(PDFName.of('Group'), pdfDoc.context.obj({ Type: 'Group', S: 'Transparency' }));
          }
          const overlayAlpha = Math.min(1, Math.max(0, docState.overlayOpacity));
          const overlayGsKey = page.node.newExtGState('GS', pdfDoc.context.obj({
            Type: 'ExtGState',
            ca: overlayAlpha,
            CA: overlayAlpha,
          }));
          
          const offset = docState.overlayOffset || { x: 0, y: 0 };
          const scaleFactor = vW / CANVAS_BASE_WIDTH;
          const scaledOffsetX = offset.x * scaleFactor;
          const scaledOffsetY = offset.y * scaleFactor;
          
          const rawW = embeddedPage.width;
          const rawH = embeddedPage.height;
          
          const visualWNative = isOverlayRotated ? rawH : rawW;
          const visualHNative = isOverlayRotated ? rawW : rawH;
          
          const embScale = vW / visualWNative;
          
          const overlayVisualWidth = vW;
          const overlayVisualHeight = visualHNative * embScale;
          
          const vCx = scaledOffsetX + (overlayVisualWidth / 2);
          const vCy = scaledOffsetY + (overlayVisualHeight / 2);
          
          const { x: pCx, y: pCy } = getPhysicalCoords(vCx, vCy, pW, pH, pageRotation);
          
          pdfLayers.begin(page, OVERLAY_LAYER);
          page.pushOperators(
            pushGraphicsState(),
            translate(pCx, pCy),
            rotateDegrees(pageRotation),
            rotateDegrees(-overlayRotation),
            translate(-(rawW * embScale) / 2, -(rawH * embScale) / 2),
            setGraphicsState(overlayGsKey)
          );
          
          page.drawPage(embeddedPage, {
              x: 0,
              y: 0,
              width: rawW * embScale,
              height: rawH * embScale,
          });
          
          page.pushOperators(popGraphicsState());
          pdfLayers.end(page, OVERLAY_LAYER);
          overlayRef = embeddedPage.ref;
       } catch (e) {
          console.error("[Export] Failed to embed overlay PDF:", e);
       }
    }

    // Camera coverage, cable routes and jumpers under the devices, as on screen. Always drawn, each
    // in its own PDF layer, switched on as on screen.
    const planPainter = makePlanPainter(page, vW / CANVAS_BASE_WIDTH, pW, pH, pageRotation);
    pdfLayers.wrap(page, COVERAGE_LAYER, () =>
      drawCameraCoverage(planPainter, docState.objects, visibleLayerIds, feetPerUnit(docState.measureCalibration), uiState.coverageSolid));
    pdfLayers.wrap(page, ROUTES_LAYER, () => drawCableRoutes(planPainter, docState.cableRoutes, docState.objects));
    pdfLayers.wrap(page, JUMPERS_LAYER, () => drawJumpers(planPainter, docState.objects, visibleLayerIds, uiState.jumperFilter));
    const idfColorOf = idfColorResolver(docState.objects, docState.cableRoutes);

    // Pass 1: Draw non-text objects (images, icons, paths)
    for (const obj of sortedObjects) {
       const layer = docState.layers.find(l => l.id === obj.layerId);
       if (!layer || !exportedLayerIds.has(layer.id)) continue;
       if (obj.type === 'text') continue; // Handle text in second pass
       pdfLayers.begin(page, layer.id);
       try {

         const scaleFactor = vW / CANVAS_BASE_WIDTH;
         const scaledWidth = obj.width * scaleFactor;
         const scaledHeight = obj.height * scaleFactor;
         
         if (obj.type === 'path' && obj.pathData) {
            const commands = obj.pathData.split(' ');
            // Coverage areas dashed, as on screen.
            const dashArray = isCoverageArea(obj) ? [6 * scaleFactor, 4 * scaleFactor] : undefined;
            if (commands.length >= 3) {
               if (commands[0] === 'M') {
                   const { x, y } = getPhysicalCoords(parseFloat(commands[1]) * scaleFactor, parseFloat(commands[2]) * scaleFactor, pW, pH, pageRotation);
                   page.moveTo(x, y);
               }
               for (let i = 3; i < commands.length; i+=3) {
                   if (commands[i] === 'L') {
                       const { x, y } = getPhysicalCoords(parseFloat(commands[i+1]) * scaleFactor, parseFloat(commands[i+2]) * scaleFactor, pW, pH, pageRotation);
                       page.drawLine({
                           start: { x: page.getX(), y: page.getY() },
                           end: { x, y },
                           thickness: (obj.strokeWidth || 2) * scaleFactor,
                           color: obj.color ? hexToRgb(obj.color) : hexToRgb('#000000'),
                           dashArray,
                       });
                       page.moveTo(x, y);
                   }
               }
            }
            continue;
         }

         const vCx = (obj.x * scaleFactor) + scaledWidth / 2;
         const vCy = (obj.y * scaleFactor) + scaledHeight / 2;
         const { x: pCx, y: pCy } = getPhysicalCoords(vCx, vCy, pW, pH, pageRotation);
         const totalRotation = pageRotation - (obj.rotation || 0);
         
         page.pushOperators(
           pushGraphicsState(),
           translate(pCx, pCy),
           rotateDegrees(totalRotation),
           translate(-scaledWidth / 2, -scaledHeight / 2)
         );
         
         if (obj.type === 'image' && obj.content) {
            try {
              let contentToEmbed = obj.content;
              if (obj.content.startsWith('data:image/svg+xml')) {
                  contentToEmbed = await svgToPng(obj.content, scaledWidth, scaledHeight, obj.color);
              } else if (obj.isFill && obj.color) {
                  // The fill may have been recoloured after it was created.
                  contentToEmbed = await tintImage(obj.content, obj.color);
              }
              const image = contentToEmbed.startsWith('data:image/png') 
                  ? await pdfDoc.embedPng(contentToEmbed) 
                  : await pdfDoc.embedJpg(contentToEmbed);

              const ratio = Math.min(scaledWidth / image.width, scaledHeight / image.height);
              const finalW = image.width * ratio;
              const finalH = image.height * ratio;
              
              page.drawImage(image, {
                x: (scaledWidth - finalW) / 2,
                y: (scaledHeight - finalH) / 2,
                width: finalW,
                height: finalH,
                opacity: (obj.opacity ?? 1) * (layer.opacity ?? 1) * lvIconOpacity(obj),
              });
            } catch (e) { console.error("Embed fail", e); }
         } else if (obj.type === 'icon') {
            const color = obj.color ? hexToRgb(obj.color) : hexToRgb('#ef4444');
            const minSide = Math.min(scaledWidth, scaledHeight);
            const offX = (scaledWidth - minSide) / 2;
            const offY = (scaledHeight - minSide) / 2;

            const lvIcon = LV_ICONS[obj.content || ''];
            if (obj.content === BLINDSPOT_ICON) {
               drawBlindspot(page, scaledWidth, scaledHeight, obj.color || BLINDSPOT_COLOR, (obj.opacity ?? 1) * (layer.opacity ?? 1), scaleFactor);
            } else if (lvIcon) {
               // SVG grid (y down) scaled into the square box; pdf-lib flips y, so the origin is the box's top-left.
               // Line width is in grid units, keeping the on-screen stroke proportion.
               page.drawSvgPath(lvIcon.d, {
                  x: offX, y: offY + minSide, scale: minSide / LV_ICON_GRID,
                  borderColor: color, borderWidth: 2, borderLineCap: LineCapStyle.Round,
                  borderOpacity: (obj.opacity ?? 1) * (layer.opacity ?? 1) * lvIconOpacity(obj),
               });
            } else if (obj.content === 'circle') {
               page.drawEllipse({ x: scaledWidth / 2, y: scaledHeight / 2, xScale: minSide / 2, yScale: minSide / 2, borderColor: color, borderWidth: 2 });
            } else {
               const pathData = buildIconPath(obj.content || 'square', scaledWidth, scaledHeight, minSide, offX, offY);
               if (pathData) page.drawSvgPath(pathData, { borderColor: color, borderWidth: 2 });
               if (obj.content === 'camera') {
                  page.drawEllipse({ x: scaledWidth / 2, y: offY + minSide * 0.4, xScale: minSide * 0.25, yScale: minSide * 0.25, borderColor: color, borderWidth: 2 });
               }
            }
         }
         page.pushOperators(popGraphicsState());
         if (obj.type === 'icon' || obj.type === 'image') {
            drawObjectLvMarks(planPainter, obj, helveticaBoldFont, idfColorOf(obj), pageRotation);
         }

         const label = objectLabel(obj, uiState.showMountHeights);
         const labelText = label ? pdfSafeText(helveticaFont, label) : '';
         if (labelText) {
            const labelFontSize = docState.exportSettings.labelFontSize * scaleFactor;
            const textWidth = helveticaFont.widthOfTextAtSize(labelText, labelFontSize);
            const boxWidth = textWidth + labelFontSize;
            const { centerX, baselineY } = getLabelAnchor(
              obj.labelPosition ?? DEFAULT_LABEL_POSITION,
              { cx: vCx, cy: vCy, width: scaledWidth, height: scaledHeight },
              boxWidth,
              labelFontSize,
              obj.labelOffset && { x: obj.labelOffset.x * scaleFactor, y: obj.labelOffset.y * scaleFactor },
            );

            if (obj.labelOffset) {
              // Dashed leader line in the object's colour from the object to its dragged label.
              const leader = getLeaderLine(
                { cx: vCx, cy: vCy, w: scaledWidth, h: scaledHeight },
                { cx: centerX, cy: baselineY - labelFontSize / 4, w: boxWidth, h: labelFontSize * 1.5 },
                labelFontSize * 0.3,
              );
              if (leader) {
                page.drawLine({
                  start: getPhysicalCoords(leader.from.x, leader.from.y, pW, pH, pageRotation),
                  end: getPhysicalCoords(leader.to.x, leader.to.y, pW, pH, pageRotation),
                  thickness: Math.max(0.3, labelFontSize * 0.08),
                  color: hexToRgb(obj.color || '#000000'),
                  dashArray: [labelFontSize * 0.4, labelFontSize * 0.3],
                  opacity: layer.opacity ?? 1,
                });
              }
            }
            // Anchor corners are computed in visual space and mapped individually, so the label stays
            // on the chosen side on rotated pages too.
            const boxCorner = getPhysicalCoords(centerX - boxWidth / 2, baselineY + labelFontSize / 2, pW, pH, pageRotation);
            const textStart = getPhysicalCoords(centerX - textWidth / 2, baselineY, pW, pH, pageRotation);
            
            page.drawRectangle({
               x: boxCorner.x, y: boxCorner.y, 
               width: boxWidth, height: labelFontSize * 1.5,
               color: hexToRgb('#ffffff'), opacity: 0.6, rotate: degrees(pageRotation),
            });
            page.drawText(labelText, {
               x: textStart.x, y: textStart.y, size: labelFontSize, font: helveticaFont, color: hexToRgb('#000000'), rotate: degrees(pageRotation),
            });
         }
       } finally {
         pdfLayers.end(page, layer.id);
       }
    }

    // Pass 2: Draw Text objects on top of everything
    for (const obj of sortedObjects) {
       if (obj.type !== 'text' || !obj.content) continue;
       const layer = docState.layers.find(l => l.id === obj.layerId);
       if (!layer || !exportedLayerIds.has(layer.id)) continue;

       const scaleFactor = vW / CANVAS_BASE_WIDTH;
       const scaledWidth = obj.width * scaleFactor;
       const scaledHeight = obj.height * scaleFactor;
       const totalRotation = pageRotation - (obj.rotation || 0);
       const scaledFontSize = (obj.fontSize || 16) * scaleFactor;

       const padding = 4 * scaleFactor;
       const textColor = obj.color ? hexToRgb(obj.color) : hexToRgb('#000000');
       const font = obj.fontWeight === 'bold' ? helveticaBoldFont : helveticaFont;
       
       const maxWidth = scaledWidth - (padding * 2);
       const words = obj.content.split(' ');
       const lines: string[] = [];
       let currentLine = '';

       for (const word of words) {
         const testLine = currentLine ? `${currentLine} ${word}` : word;
         const width = font.widthOfTextAtSize(testLine, scaledFontSize);
         if (width <= maxWidth) {
           currentLine = testLine;
         } else {
           if (currentLine) lines.push(currentLine);
           currentLine = word;
         }
       }
       if (currentLine) lines.push(currentLine);

       pdfLayers.wrap(page, layer.id, () => lines.forEach((line, index) => {
         // Adjusting yOffset to match browser rendering more closely
         // Changing 0.85 to 0.75 to lift the text slightly
         const yOffset = padding + (index + 0.75) * scaledFontSize;
         if (yOffset <= scaledHeight + scaledFontSize) { 
           const { x: pLx, y: pLy } = getPhysicalCoords(
             (obj.x * scaleFactor) + padding,
             (obj.y * scaleFactor) + yOffset,
             pW, pH, pageRotation
           );

           page.drawText(line, {
             x: pLx,
             y: pLy, 
             size: scaledFontSize,
             font: font,
             color: textColor,
             rotate: degrees(totalRotation),
             opacity: (obj.opacity ?? 1) * (layer.opacity ?? 1),
           });
         }
       }));
    }

    pdfLayers.finish();
    if (overlayRef && overlayOcg) registerEmbeddedLayers(pdfDoc, overlayRef, overlayOcg, `${docState.overlayPdfFile?.name ?? 'Overlay'} layers`);

    // The plan's data travels with the PDF (attachment): enough to import the project back, or to
    // build its 3D view, from the PDF alone. Built before the crop, which replaces the page.
    const planData = buildPlanData({
      doc: docState, projectName, layerIds: exportedLayerIds, sourcePage: page,
      sourcePageNumber: uiState.currentPage, pageIndex: uiState.currentPage - 1, sourceLayers,
    });

    if (docState.exportSettings.crop) {
      await cropPageToPaper(pdfDoc, uiState.currentPage - 1, docState.exportSettings.crop);
    }

    if (docState.exportSettings.includeCableSummary) {
      appendLvPages(pdfDoc, { regular: helveticaFont, bold: helveticaBoldFont }, {
        projectName, objects: docState.objects, routes: docState.cableRoutes,
        calibration: docState.measureCalibration, settings: docState.lvSettings, customIcons: docState.customIcons,
      });
    }

    await attachPlanData(pdfDoc, planData);
    const pdfBytes = await pdfDoc.save();
    const name = toSafeFileName(fileName ?? '') || projectName || 'edited-document';
    saveAs(new Blob([pdfBytes], { type: 'application/pdf' }), `${name}.pdf`);
  }, [docState, uiState.currentPage, uiState.showCableRoutes, uiState.showJumpers, uiState.jumperFilter, uiState.showCameraCoverage, uiState.coverageSolid, uiState.showMountHeights, projectName]);

  return { handleExportProject, handleFlattenAndDownload, projectName };
};
