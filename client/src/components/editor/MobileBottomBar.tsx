import React, { useEffect, useRef, useState } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { useDocument, useUI } from '@/lib/editor-context';
import { useCurrentUser } from '@/hooks/useAuth';
import { useUploadFile } from '@/hooks/useProjects';
import { useFieldActions } from '@/hooks/useFieldActions';
import { useObjectCreation } from '@/hooks/useObjectCreation';
import { compressImageToFile } from '@/core/image-compress';
import { STATUSES, type ObjectStatus } from '@/core/status';
import { CANVAS_BASE_WIDTH } from '@/core/constants';
import { CABLE_LABEL, LV_ICON_TYPES, LV_ICONS, defaultObjectNames, formatCables, objectTypeName } from '@/core/lv-icons';
import { hasCables, isCableDevice } from '@/core/cable-routing';
import { AlertCircle, Cable, Camera, Circle, CopyPlus, Images, Info, Loader2, Minus, Move, Plus, Square, Trash2, Triangle, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { BlindspotShape, CoverageAreaShape } from './BlindspotShape';
import { BLINDSPOT_ICON } from '@/core/camera-coverage';
import { Checkbox } from '@/components/ui/checkbox';
import { ObjectPhotoGallery } from './ObjectPhotoGallery';
import { LvIcon } from './LvIcon';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer';
import { PMObjectDetailsPanel } from './PMObjectDetailsPanel';
import { MobileJumperChip, useObjectJumpers } from './MobileJumpers';
import { gatedStatus, jumperTitle } from '@/core/jumpers';
import type { CableSpec, EditorObject } from '@/lib/types';
import { cn } from '@/lib/utils';
import { AppVersion } from '@/components/AppVersion';

/** Shapes from the desktop toolbar offered on the phone (same icon types). */
const SHAPES = [
  { type: 'square', label: 'Square', icon: Square },
  { type: 'circle', label: 'Circle', icon: Circle },
  { type: 'triangle', label: 'Triangle', icon: Triangle },
] as const;

const ADD_TILE = "flex h-20 flex-col items-center justify-center gap-1 rounded-xl border border-border bg-background px-1 text-center text-[11px] font-medium leading-tight active:bg-muted";

/** One big labelled button of the phone action row. */
const ActionButton = ({ icon: Icon, label, onClick, disabled, active, testId }: {
  icon: typeof Camera; label: string; onClick: () => void; disabled?: boolean; active?: boolean; testId: string;
}) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    data-testid={testId}
    className={cn(
      "flex flex-1 flex-col items-center justify-center gap-0.5 rounded-xl h-14 text-[11px] font-semibold transition-colors disabled:opacity-40",
      active ? "bg-primary text-primary-foreground" : "bg-muted/60 active:bg-muted"
    )}
  >
    <Icon className="h-5 w-5" />
    {label}
  </button>
);

/**
 * Cable counts of the selected device, right in the bar: placing a device in the field starts it with its
 * type's default cables, and the count actually needed there is set with − / + without opening the details.
 * Only this device changes — the type's default stays (the details sheet still sets the default).
 */
const MobileCableCounts = ({ object, onChange }: { object: EditorObject; onChange: (cables: CableSpec[]) => void }) => {
  const cables = object.cables ?? [];
  const setCount = (i: number, count: number) => onChange(cables.map((c, j) => (j === i ? { ...c, count } : c)));
  return (
    <div className="-mx-3 flex items-center gap-2 overflow-x-auto px-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" data-testid="mobile-cable-counts">
      <Cable className="h-4 w-4 shrink-0 text-muted-foreground" aria-label="Cables" />
      {cables.length === 0 ? (
        <Button variant="outline" className="h-9 gap-1 px-3 text-xs" onClick={() => onChange([{ type: 'CAT6', count: 1 }])} data-testid="mobile-cable-add">
          <Plus className="h-4 w-4" /> Cat6 cable
        </Button>
      ) : cables.map((c, i) => (
        <div key={c.type + i} className="flex shrink-0 items-center rounded-full border border-border">
          <span className="pl-3 pr-1 text-xs font-medium">{CABLE_LABEL[c.type]}</span>
          <Button variant="ghost" size="icon" className="h-9 w-9 rounded-full" disabled={c.count <= 1}
            onClick={() => setCount(i, c.count - 1)} aria-label={`Fewer ${CABLE_LABEL[c.type]}`} data-testid={`mobile-cable-minus-${c.type}`}>
            <Minus className="h-4 w-4" />
          </Button>
          <span className="min-w-[1.5rem] text-center text-sm font-bold tabular-nums" data-testid={`mobile-cable-count-${c.type}`}>{c.count}</span>
          <Button variant="ghost" size="icon" className="h-9 w-9 rounded-full" disabled={c.count >= 999}
            onClick={() => setCount(i, c.count + 1)} aria-label={`More ${CABLE_LABEL[c.type]}`} data-testid={`mobile-cable-plus-${c.type}`}>
            <Plus className="h-4 w-4" />
          </Button>
        </div>
      ))}
    </div>
  );
};

/**
 * Phone layout: a simplified editor in one bottom bar — status, photos, duplicate, add, move.
 * Moving is "Move, then tap the new place" (dragging a small icon fights with scrolling on a phone).
 */
export const MobileBottomBar: React.FC = () => {
  const { state: docState, dispatch: docDispatch } = useDocument();
  const { state: uiState, dispatch: uiDispatch } = useUI();
  const { data: user } = useCurrentUser();
  const { handleAddIcon } = useObjectCreation();
  const isTech = user?.role === 'TECH';
  /** The object's full details sheet: PMs and admins (an admin has at least a PM's rights everywhere). */
  const canOpenDetails = user?.role === 'PM' || user?.role === 'admin';

  const uploadFileMutation = useUploadFile();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [isGalleryOpen, setIsGalleryOpen] = useState(false);
  const [isDetailsOpen, setIsDetailsOpen] = useState(false);
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [moving, setMoving] = useState(false);
  /** Issue comment being written in the popup; null = popup closed. */
  const [issueDraft, setIssueDraft] = useState<string | null>(null);
  /** Status picked while jumpers here are not pulled: "mark them pulled too?"; null = not asking. */
  const [jumperAsk, setJumperAsk] = useState<ObjectStatus | null>(null);

  const selectedObjectId = uiState.selectedObjectIds[0];
  const selectedObject = docState.objects.find(o => o.id === selectedObjectId);
  /** Status shown as picked (no status yet = Planned, as everywhere else). */
  const current = selectedObject?.status ?? 'PLANNED';
  const layerLocked = !!docState.layers.find(l => l.id === selectedObject?.layerId)?.locked;
  const canEdit = !isTech && !!selectedObject && !layerLocked && !selectedObject.isFill && selectedObject.type !== 'path';
  const canDelete = !isTech && !!selectedObject && !layerLocked;
  /** Cable counts are edited in the bar by those who may edit cables in the details (PMs, admins). */
  const canEditCables = canOpenDetails && !!selectedObject && !layerLocked && isCableDevice(selectedObject);
  /** Technicians move too — as a change request for the PM. */
  const field = useFieldActions();
  const canMove = !!selectedObject && !layerLocked && !selectedObject.isFill && selectedObject.type !== 'path' && field.techMode('move') !== 'off';
  const name = selectedObject
    ? selectedObject.name || defaultObjectNames(docState.objects, docState.customIcons).get(selectedObject.id) || 'Object'
    : '';

  // Move ends when the object is deselected or another one is selected.
  useEffect(() => { setMoving(false); setIssueDraft(null); setJumperAsk(null); }, [selectedObjectId]);
  const { notPulled } = useObjectJumpers(selectedObjectId);

  // The status row scrolls sideways: bring the object's current status into view when it is selected.
  const statusRowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    statusRowRef.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [selectedObjectId]);

  // Move: the next tap on the plan places the object's center there (captured before the canvas sees it).
  useEffect(() => {
    if (!moving || !selectedObject) return;
    const onClick = (e: MouseEvent) => {
      const page = document.querySelector<HTMLElement>('[data-canvas-page]');
      if (!page || !page.contains(e.target as Node)) return;
      e.stopPropagation();
      e.preventDefault();
      const rect = page.getBoundingClientRect();
      const px = (e.clientX - rect.left) / uiState.scale;
      const py = (e.clientY - rect.top) / uiState.scale;
      const x = Math.max(0, Math.min(CANVAS_BASE_WIDTH - selectedObject.width, px - selectedObject.width / 2));
      const y = Math.max(0, Math.min(docState.pdfCanvasHeight - selectedObject.height, py - selectedObject.height / 2));
      if (isTech) field.requestChange(selectedObject.id, { x, y });
      else docDispatch({ type: 'UPDATE_OBJECT', payload: { id: selectedObject.id, updates: { x, y } } });
      setMoving(false);
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [moving, selectedObject, uiState.scale, docState.pdfCanvasHeight, docDispatch]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0 || !selectedObjectId) return;

    setIsUploading(true);
    try {
      for (const file of files) {
        const result = await uploadFileMutation.mutateAsync({
          file: await compressImageToFile(file),
          projectId: docState.projectId || undefined
        });

        // Attached on the server right away (it records who added it).
        await field.send([{ type: 'addPhoto', objectId: selectedObjectId, url: result.url }]);
      }
    } catch (error) {
      console.error('Error uploading photos:', error);
    } finally {
      setIsUploading(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const setStatus = (status: ObjectStatus) => {
    if (!selectedObject) return;
    // Issue: ask for a comment first; Cancel leaves the status as it was.
    if (status === 'ISSUE') {
      setIssueDraft(selectedObject.issueDescription ?? '');
      return;
    }
    // Pulled or later while a jumper here is not: the object would still show Planned — ask about the jumpers.
    if (notPulled.length && gatedStatus(status, true) !== status) {
      setJumperAsk(status);
      return;
    }
    field.setStatus([selectedObject.id], status);
  };

  const answerJumperAsk = (withJumpers: boolean) => {
    if (!selectedObject || !jumperAsk) return;
    field.setStatus([selectedObject.id], jumperAsk);
    if (withJumpers) field.setJumpersStatus(notPulled.map(l => ({ fromId: l.from.id, jumperId: l.jumper.id })), 'CABLE_PULLED');
    setJumperAsk(null);
  };

  const saveIssue = () => {
    if (!selectedObject || issueDraft === null) return;
    field.setStatus([selectedObject.id], 'ISSUE', issueDraft.trim());
    setIssueDraft(null);
  };

  const duplicate = () => {
    if (!selectedObject) return;
    docDispatch({ type: 'DUPLICATE_OBJECT', payload: { id: selectedObject.id, newId: uuidv4() } });
  };

  const remove = () => {
    if (!selectedObject || !window.confirm(`Delete ${name}?`)) return;
    docDispatch({ type: 'DELETE_OBJECT', payload: selectedObject.id });
  };

  const addIcon = (type: string) => {
    handleAddIcon(type);
    setIsAddOpen(false);
  };

  const photoCount = selectedObject?.photos?.length || 0;

  return (
    <>
      <div className="shrink-0 bg-background border-t border-border shadow-[0_-4px_12px_rgba(0,0,0,0.06)] relative z-10 px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] space-y-2" data-testid="mobile-bar">
        <AppVersion className="pointer-events-none absolute right-2 -top-5 rounded bg-background/80 px-1 text-[10px] leading-4" />
        {moving && selectedObject ? (
          <div className="flex items-center gap-2 h-14">
            <Move className="h-5 w-5 text-primary shrink-0" />
            <span className="flex-1 text-sm font-medium">Tap the plan where <b>{name}</b> should go</span>
            <Button variant="outline" className="h-11" onClick={() => setMoving(false)} data-testid="mobile-move-cancel">Cancel</Button>
          </div>
        ) : selectedObject ? (
          <>
            {/* Name + details / deselect */}
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="flex min-w-0 flex-1 flex-col text-left"
                onClick={() => canOpenDetails && setIsDetailsOpen(true)}
                disabled={!canOpenDetails}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-sm font-bold" data-testid="mobile-object-name">{name}</span>
                  {canOpenDetails && <Info className="h-4 w-4 shrink-0 text-muted-foreground" />}
                </span>
                {!canEditCables && hasCables(selectedObject) && (
                  <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground" data-testid="mobile-object-cables">
                    <Cable className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{formatCables(selectedObject.cables)}</span>
                  </span>
                )}
              </button>
              <MobileJumperChip object={selectedObject} name={name} />
              {canDelete && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-9 w-9 shrink-0 text-destructive"
                  onClick={remove}
                  aria-label="Delete"
                  data-testid="mobile-delete"
                >
                  <Trash2 className="h-5 w-5" />
                </Button>
              )}
              <Button variant="ghost" size="icon" className="h-9 w-9 shrink-0" onClick={() => uiDispatch({ type: 'SELECT_OBJECT', payload: null })} aria-label="Deselect">
                <X className="h-5 w-5" />
              </Button>
            </div>

            {canEditCables && (
              <MobileCableCounts
                object={selectedObject}
                onChange={cables => docDispatch({ type: 'SET_OBJECT_CABLES', payload: { ids: [selectedObject.id], cables, keepDefaults: true } })}
              />
            )}

            {/* Status: one row, scrolled sideways (full names, no wrapping into several rows). */}
            {selectedObject.type !== 'text' && (
              <div
                ref={statusRowRef}
                className="-mx-3 flex gap-1.5 overflow-x-auto overscroll-x-contain px-3 snap-x [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                data-testid="mobile-status-row"
              >
                {STATUSES.map(s => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => setStatus(s.id)}
                    aria-pressed={current === s.id}
                    data-testid={`mobile-status-${s.id}`}
                    className={cn(
                      "flex h-10 shrink-0 snap-start items-center justify-center gap-1.5 rounded-full border px-3 text-xs font-bold whitespace-nowrap",
                      current === s.id
                        ? "bg-primary text-primary-foreground border-primary"
                        : "bg-background border-border"
                    )}
                  >
                    <span className={cn("h-2.5 w-2.5 shrink-0 rounded-full", s.dot)} />
                    {s.short}
                  </button>
                ))}
              </div>
            )}

            {/* Actions */}
            <div className="flex gap-1.5">
              <ActionButton
                icon={isUploading ? Loader2 : Camera}
                label="Photo"
                onClick={() => fileInputRef.current?.click()}
                disabled={isUploading}
                testId="mobile-photo"
              />
              <ActionButton icon={Images} label={`Photos (${photoCount})`} onClick={() => setIsGalleryOpen(true)} testId="mobile-gallery" />
              {canEdit && <ActionButton icon={CopyPlus} label="Copy" onClick={duplicate} testId="mobile-duplicate" />}
              {canMove && <ActionButton icon={Move} label={isTech && field.techMode('move') === 'request' ? 'Request move' : 'Move'} onClick={() => setMoving(true)} testId="mobile-move" />}
              {!isTech && <ActionButton icon={Plus} label="Add" onClick={() => setIsAddOpen(true)} testId="mobile-add" />}
            </div>
          </>
        ) : (
          <div className="flex items-center gap-3 h-14">
            <div className="flex items-center gap-2 shrink-0">
              <Checkbox
                id="status-colors-mobile"
                checked={uiState.showStatusColors}
                onCheckedChange={() => uiDispatch({ type: 'TOGGLE_STATUS_COLORS' })}
              />
              <label htmlFor="status-colors-mobile" className="text-xs font-semibold whitespace-nowrap">By status</label>
            </div>
            <span className="flex-1 text-xs text-muted-foreground">Tap an object</span>
            {!isTech && (
              <Button className="h-12 gap-1.5 rounded-full px-5" onClick={() => setIsAddOpen(true)} data-testid="mobile-add">
                <Plus className="h-5 w-5" /> Add
              </Button>
            )}
          </div>
        )}

        <input
          type="file"
          ref={fileInputRef}
          className="hidden"
          accept="image/*"
          multiple
          onChange={handleFileChange}
          {...({ capture: 'environment' } as any)}
        />
      </div>

      {/* Add: device icons, placed in the middle of the visible plan */}
      <Drawer open={isAddOpen} onOpenChange={setIsAddOpen}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>Add</DrawerTitle>
          </DrawerHeader>
          <div className="max-h-[60vh] overflow-y-auto px-4 pb-6 space-y-3" data-testid="mobile-add-sheet">
            <div className="grid grid-cols-3 gap-2">
              {LV_ICON_TYPES.map(type => (
                <button
                  key={type}
                  type="button"
                  onClick={() => addIcon(type)}
                  data-testid={`mobile-add-${type}`}
                  className={ADD_TILE}
                >
                  <LvIcon type={type} className="h-7 w-7" />
                  {LV_ICONS[type].label}
                </button>
              ))}
            </div>
            <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Shapes</div>
            <div className="grid grid-cols-3 gap-2">
              {SHAPES.map(({ type, label, icon: Icon }) => (
                <button
                  key={type}
                  type="button"
                  onClick={() => addIcon(type)}
                  data-testid={`mobile-add-${type}`}
                  className={ADD_TILE}
                >
                  <Icon className="h-7 w-7" />
                  {label}
                </button>
              ))}
              <button
                type="button"
                onClick={() => addIcon(BLINDSPOT_ICON)}
                data-testid="mobile-add-blindspot"
                className={ADD_TILE}
              >
                <BlindspotShape className="h-6 w-9" />
                Camera blindspot
              </button>
              <button
                type="button"
                onClick={() => { uiDispatch({ type: 'SET_TOOL', payload: 'area' }); setIsAddOpen(false); }}
                data-testid="mobile-add-coverage-area"
                className={ADD_TILE}
              >
                <CoverageAreaShape className="h-6 w-9" />
                Coverage area
              </button>
            </div>
          </div>
        </DrawerContent>
      </Drawer>

      {canOpenDetails && selectedObject && (
        <Drawer open={isDetailsOpen} onOpenChange={setIsDetailsOpen}>
          <DrawerContent>
            <DrawerHeader>
              <DrawerTitle>{name}</DrawerTitle>
            </DrawerHeader>
            <PMObjectDetailsPanel />
          </DrawerContent>
        </Drawer>
      )}

      {/* Issue: comment popup — Save sets the status with the comment, Cancel changes nothing. */}
      <Dialog open={issueDraft !== null} onOpenChange={open => !open && setIssueDraft(null)}>
        <DialogContent className="max-w-sm" data-testid="mobile-issue-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-1.5 text-red-600">
              <AlertCircle className="h-5 w-5" /> Issue — {name}
            </DialogTitle>
          </DialogHeader>
          <Textarea
            autoFocus
            placeholder="Describe the issue..."
            value={issueDraft ?? ''}
            onChange={e => setIssueDraft(e.target.value)}
            className="min-h-[100px] text-base"
            data-testid="mobile-issue-text"
          />
          <DialogFooter className="flex-row gap-2 sm:justify-end">
            <Button variant="outline" className="h-11 flex-1 sm:flex-none" onClick={() => setIssueDraft(null)} data-testid="mobile-issue-cancel">
              Cancel
            </Button>
            <Button variant="destructive" className="h-11 flex-1 sm:flex-none" onClick={saveIssue} data-testid="mobile-issue-save">
              Set Issue
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Pulled (or later) while jumpers here are not: mark them too, or only the object (it then shows Planned). */}
      <Dialog open={jumperAsk !== null} onOpenChange={open => !open && setJumperAsk(null)}>
        <DialogContent className="max-w-sm" data-testid="mobile-jumper-ask">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-1.5">
              <Cable className="h-5 w-5" /> Jumpers at {name}
            </DialogTitle>
          </DialogHeader>
          <p className="text-sm">
            {notPulled.length === 1 ? 'A jumper here is' : `${notPulled.length} jumpers here are`} not pulled yet
            ({notPulled.map(l => {
              const other = l.from.id === selectedObject?.id ? l.to : l.from;
              return `${jumperTitle(l.jumper)} → ${other.name || objectTypeName(other)}`;
            }).join('; ')}). Until {notPulled.length === 1 ? 'it is' : 'they are'}, {name} shows as Planned.
          </p>
          <DialogFooter className="flex-col gap-2 sm:flex-col">
            <Button className="h-12 w-full" onClick={() => answerJumperAsk(true)} data-testid="mobile-jumper-ask-all">
              Jumpers pulled too
            </Button>
            <Button variant="outline" className="h-12 w-full" onClick={() => answerJumperAsk(false)} data-testid="mobile-jumper-ask-object">
              Only {name}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={isGalleryOpen} onOpenChange={setIsGalleryOpen}>
        <DialogContent className="max-w-lg p-0 overflow-hidden">
          <DialogHeader className="p-4 pb-0">
            <DialogTitle>Object Photos</DialogTitle>
          </DialogHeader>
          <div className="p-4 max-h-[70vh] overflow-y-auto">
            {selectedObject && (
              <ObjectPhotoGallery
                objectId={selectedObject.id}
                photos={selectedObject.photos || []}
                photoBy={selectedObject.photoBy}
              />
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
};
