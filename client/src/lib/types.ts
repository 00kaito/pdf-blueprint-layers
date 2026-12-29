import type {SyncedDoc} from './merge-state';
import type {CropRect, PaperId, PaperOrientation} from '@/core/paper';
import type {CameraType, PlacementResult} from '@/core/camera-placement';
import type {Jumper, JumperCable, JumperType} from '@shared/jumpers';
export type {Jumper, JumperCable, JumperType} from '@shared/jumpers';
import type {ObjectComment, RequestChanges, RequestResult, TechPermissions, TechRequest} from '@shared/tech-ops';

/** Automatic camera placement in progress: the settings dialog, then the proposal shown on the plan. */
export type CameraPlacement = {
  step: 'dialog' | 'preview';
  /** Coverage areas to fill with cameras. */
  areaIds: string[];
  /** Camera types the proposal was computed with (its cameras refer to them by id). */
  types: CameraType[];
  result: PlacementResult | null;
  /** Applying also deletes the cameras already standing in those areas. */
  removeExisting: boolean;
};

/** Part of the plan exported onto a sheet of print paper (rect in unscaled canvas units, paper's aspect). */
export type ExportCrop = {
  paper: PaperId;
  orientation: PaperOrientation;
  rect: CropRect;
};

export type Layer = {
  id: string;
  name: string;
  visible: boolean;
  locked: boolean;
  order: number;
  opacity: number; // 0–1
};

export type PlanChange = 'RELOCATE' | 'REMOVE' | 'NEW' | 'ON_HOLD';

export type CableType = 'CAT6' | 'SPEAKER' | 'POWER' | 'COAX' | 'FIBER' | 'OTHER';

export type CableSpec = { type: CableType; count: number };

/** Project-wide low-voltage settings used by the cable summary. */
export type LvSettings = {
  /** Cables a newly placed device gets, by icon type (`EditorObject.content`); updated whenever a device's cables are edited. */
  cableDefaults: Record<string, CableSpec[]>;
  portsPerPanel: 24 | 48;
  /** Service loop left in the rack, per cable (ft). */
  serviceLoopFt: number;
  /** Slack at the device, per cable (ft); also covers the drop from the ceiling while `ceilingHeightFt` is unset. */
  deviceSlackFt: number;
  /** Ceiling height (ft): cables then also get the drop from the ceiling to each device's mount height. */
  ceilingHeightFt?: number;
  /** Top of the racks (ft above the floor): with a ceiling height, the drop down to the rack per cable. */
  rackHeightFt?: number;
  /** Cable sold per box / reel (ft). */
  boxLengthFt: number;
  /** What technicians may change in this project, and whether it needs the PM's approval. */
  techPermissions: TechPermissions;
};

/**
 * Cable route (tray / J-hook path) drawn on the plan: control points in unscaled canvas units, joined
 * by straight horizontal / vertical runs. Cables follow routes to their rack.
 */
export type CableRoute = {
  id: string;
  points: { x: number; y: number }[];
  /** Rack / IDF whose cables use this route; unset = shared by all racks. */
  rackId?: string;
};

export type EditorObject = {
  id: string;
  type: 'text' | 'image' | 'icon' | 'path';
  x: number;
  y: number;
  width: number;
  height: number;
  layerId: string;
  name?: string; // User-defined name
  /** Side of the object the name label is drawn on (default 'bottom'). */
  labelPosition?: 'bottom' | 'top' | 'left' | 'right';
  /**
   * Manually dragged label: offset of the label centre from the object centre, in unscaled canvas
   * units. Overrides `labelPosition`; a dashed leader line then connects the label to the object.
   */
  labelOffset?: { x: number; y: number };
  content?: string; // For text or image URL
  pathData?: string; // For SVG paths
  metadata?: {
    socketId?: string;
    patchPanelPort?: string;
    switchId?: string;
    cableId?: string;
    /** Rack the cables home-run to; unset = the rack with the shortest run. */
    rackId?: string;
  };
  color?: string;
  strokeWidth?: number;
  fontSize?: number;
  fontWeight?: string; // 'normal' | 'bold'
  opacity?: number;
  rotation?: number; // Rotation in degrees
  photos?: string[];
  /** Who added each photo (user id), by URL — a technician may remove only their own. */
  photoBy?: Record<string, string>;
  status?: 'PLANNED' | 'CABLE_PULLED' | 'TERMINATED' | 'TESTED' | 'APPROVED' | 'ISSUE';
  statusUpdatedAt?: string;
  statusUpdatedBy?: string;
  issueDescription?: string;
  /** Design change, independent of the install progress in `status`. */
  change?: PlanChange;
  /** Where the object stood when it was marked RELOCATE — drawn as a ghost with an arrow to the new spot. */
  changeOrigin?: { x: number; y: number };
  /** Coverage area: cameras that must see it; unset / empty = every camera. */
  coverageCameraIds?: string[];
  /**
   * Height of the device / its box above the finished floor, inches; unset = the type's default
   * (see `mountHeightIn`), `MOUNT_CEILING` = in the ceiling, whatever its height.
   */
  mountHeightIn?: number;
  /** CCTV camera field of view; unset values use the type's defaults (30 ft / 110°, 360° camera 18 ft / 360°). */
  camera?: { rangeFt?: number; angleDeg?: number };
  changeNote?: string;
  changeUpdatedAt?: string;
  changeUpdatedBy?: string;
  /** Cables home-run from this point to its rack. */
  cables?: CableSpec[];
  /** Cables from this object to other objects (TV → floor box…), see @shared/jumpers. */
  jumpers?: Jumper[];
  /** Comment threads (plain strings in older projects, see `normalizeComments`). */
  comments?: ObjectComment[];
  /** A technician's change request waiting for the PM (move / rename / IDF). */
  techRequest?: TechRequest;
  /** The PM's decision on the last request. */
  requestResult?: RequestResult;
  /** Technician who last changed it directly (projects that allow that without a request), and when. */
  editedBy?: string;
  editedAt?: string;
  /** When a technician last set the label position (a PM's save keeps a newer one). */
  labelUpdatedAt?: string;
  notes?: string;
  /** Area filled with the paint-bucket tool (content = colour PNG mask); lives in the Colors layer. */
  isFill?: boolean;
};

/**
 * Scale reference for the measuring tape, set with the calibration tool: a line drawn over a known
 * dimension of the blueprint. Stored in unscaled canvas units, so it is independent of the zoom.
 */
export type MeasureCalibration = {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Real length of the reference line, in feet. */
  feet: number;
};

export type DocumentState = {
  projectId: string | null;
  pdfFileId: string | null;
  overlayPdfFileId: string | null;
  pdfFile: File | null;
  overlayPdfFile: File | null;
  overlayOpacity: number;
  /** Manual alignment offset of the overlay document, in unscaled canvas units. */
  overlayOffset: { x: number; y: number };
  layers: Layer[];
  objects: EditorObject[];
  clipboardObjects: EditorObject[];
  autoNumbering: {
    enabled: boolean;
    prefix: string;
    counter: number;
    template: {
      type: 'icon';
      content: string;
      color: string;
    } | null;
  };
  exportSettings: {
    labelFontSize: number;
    /** Unset = the whole page at its own size. */
    crop?: ExportCrop | null;
    /** Append the cable summary, legend and device schedule pages (off unless ticked). */
    includeCableSummary?: boolean;
    /** Export hidden layers too, as PDF layers switched off (otherwise they are left out). */
    includeHiddenLayers?: boolean;
  };
  /** Legacy: icons older projects kept inline. Moved into the shared icon library on open (useLegacyIconMigration). */
  customIcons: { id: string; url: string; name: string }[];
  pdfCanvasHeight: number;
  measureCalibration: MeasureCalibration | null;
  lvSettings: LvSettings;
  cableRoutes: CableRoute[];
};

export type UIState = {
  selectedObjectIds: string[];
  activeLayerId: string | null;
  currentPage: number;
  scale: number;
  scrollPos: { x: number; y: number };
  /** 'pan-overlay' = hand tool dragging the overlay blueprint to align it with the main one. */
  /**
   * 'calibrate' = set the measuring scale from a known dimension; 'measure' = measuring tape;
   * 'path-measure' = path measure (click / tap point after point, total length; for every role).
   */
  /** 'route' = draw cable routes (click control points). */
  /** 'wall' = draw a camera blindspot wall (click its corner points); 'area' = draw a coverage area (closed outline). */
  tool: 'select' | 'text' | 'image' | 'icon' | 'draw' | 'stamp' | 'fill' | 'pan-overlay' | 'calibrate' | 'measure' | 'path-measure' | 'route' | 'wall' | 'area' | 'jumper';
  /** Wall tool: runs at multiples of 45° only. */
  wallStraight: boolean;
  /** Wall tool: points stick to existing walls and blindspots. */
  wallSnap: boolean;
  /** Paint-bucket settings (hex colour, 0–1 opacity). */
  fillColor: string;
  fillOpacity: number;
  /** Draw (pencil) settings: hex colour and stroke width in unscaled canvas units. */
  drawColor: string;
  drawStrokeWidth: number;
  /** Straight horizontal / vertical strokes (touch replacement for holding Shift). */
  drawStraight: boolean;
  /** Touch layout: bigger controls and gesture hints (on by default on tablets). Input is `stylusOnly`. Remembered per device. */
  ipadMode: boolean;
  /** Stylus-only input: tools work only with a stylus (or mouse); fingers pan, zoom and tap. */
  stylusOnly: boolean;
  /** Measuring tape left on the blueprint (unscaled canvas units, `a` = where it was pulled from). Session only. */
  measureTape: { a: { x: number; y: number }; b: { x: number; y: number } } | null;
  /** Path measure points (unscaled canvas units), on this screen only; stays after leaving the tool until removed. */
  pathMeasure: { x: number; y: number }[];
  /** Snap dragged objects to the edges / centres of nearby objects. Remembered per device. */
  snapEnabled: boolean;
  showStatusColors: boolean;
  /**
   * A technician's own label positions (object id → offset, like `labelOffset`): only on their
   * screen, to see what is under a label — never saved or sent. Cleared when the project closes.
   */
  localLabelOffsets: Record<string, { x: number; y: number }>;
  /** Cable routes drawn on the plan (always shown while the route tool is active). */
  showCableRoutes: boolean;
  /** CCTV fields of view drawn on the plan (and exported). Remembered per device. */
  showCameraCoverage: boolean;
  /** Coverage in one colour, without the 15 ft near / far split (also exported). Remembered per device. */
  coverageSolid: boolean;
  /** Mount heights next to device labels, on the plan and in the exported PDF. Remembered per device. */
  showMountHeights: boolean;
  /** Every jumper drawn on the plan (otherwise only the selected object's). */
  showJumpers: boolean;
  /** Jumper types shown with `showJumpers`; empty = all. */
  jumperFilter: JumperType[];
  /** Jumper being drawn: its first end and the waypoints clicked so far (unscaled canvas units). */
  jumperDraft: { fromId: string; points: { x: number; y: number }[] } | null;
  /** Jumper picked on the plan (its label clicked): highlighted, edited in the panel. */
  selectedJumperId: string | null;
  /** Cables a new jumper gets (set in the jumper tool; the last ones used). */
  jumperCables: JumperCable[];
  /** Cable route selected for deleting / extending. */
  selectedRouteId: string | null;
  /** IDF the route tool draws for: a rack id, 'shared', or null = the first rack. */
  routeRackId: string | 'shared' | null;
  cableSummaryOpen: boolean;
  objectDetailsOpen: boolean;
  isImporting: boolean;
  /** Export PDF flow: its dialog, or the crop frame being adjusted on the plan (dialog hidden). */
  exportStep: 'closed' | 'dialog' | 'crop';
  placement: CameraPlacement | null;
  /** A technician's change waiting for "send as request?" (the object stays put meanwhile). */
  techRequestDraft: { objectId: string; changes: RequestChanges } | null;
  /** Object a technician long-pressed: its "request a change" form (label, cables). */
  techEditId: string | null;
};

export type EditorState = DocumentState & UIState;

export type EditorAction =
  | { type: 'SET_PROJECT_ID'; payload: string | null }
  | { type: 'SET_PDF_FILE_IDS'; payload: { pdfFileId: string | null; overlayPdfFileId: string | null } }
  | { type: 'SET_PDF'; payload: File }
  /** New revision of the blueprint: swaps the PDF, keeps layers, objects and the measuring scale. */
  | { type: 'REPLACE_PDF'; payload: { file: File; fileId: string | null } }
  | { type: 'SET_OVERLAY_PDF'; payload: File | null }
  | { type: 'SET_OVERLAY_OPACITY'; payload: number }
  | { type: 'SET_OVERLAY_OFFSET'; payload: { x: number; y: number } }
  | { type: 'ADD_LAYER'; payload: string } // name
  | { type: 'UPDATE_LAYER'; payload: { id: string; updates: Partial<Layer> } }
  | { type: 'TOGGLE_LAYER_VISIBILITY'; payload: string } // id
  | { type: 'SELECT_LAYER'; payload: string } // id
  | { type: 'SET_ACTIVE_LAYER'; payload: string } // id
  | { type: 'DELETE_LAYER'; payload: string } // id
  | { type: 'ADD_OBJECT'; payload: EditorObject }
  | { type: 'UPDATE_OBJECT'; payload: { id: string; updates: Partial<EditorObject> } }
  | { type: 'UPDATE_OBJECTS'; payload: { ids: string[]; updates: Partial<EditorObject> } }
  /** Resizes each object by `factor` around its own centre (1.2 = +20%). */
  | { type: 'SCALE_OBJECTS'; payload: { ids: string[]; factor: number } }
  /** Swaps objects for another type, keeping their label, status, photos, comments… (see replaceObjects). */
  | { type: 'REPLACE_OBJECTS'; payload: { ids: string[]; target: { type: 'icon' | 'image'; content: string } } }
  /** Moves objects by (dx, dy) (arrow keys). */
  | { type: 'NUDGE_OBJECTS'; payload: { ids: string[]; dx: number; dy: number } }
  /** Turns each object by `steps` × 45° around its centre (Ctrl + arrow); negative = anticlockwise. */
  | { type: 'ROTATE_OBJECTS'; payload: { ids: string[]; steps: number } }
  /** Clone an object next to itself (tablet double tap); the clone gets `newId` and is selected. */
  | { type: 'DUPLICATE_OBJECT'; payload: { id: string; newId: string } }
  /** A different label per object (bulk rename with a numbering pattern) — one undo step. */
  | { type: 'RENAME_OBJECTS'; payload: Record<string, string> }
  | { type: 'DELETE_OBJECT'; payload: string }
  | { type: 'DELETE_OBJECTS'; payload: string[] }
  | { type: 'SELECT_OBJECT'; payload: string | null }
  | { type: 'TOGGLE_OBJECT_SELECTION'; payload: string }
  | { type: 'SET_SELECTION'; payload: string[] }
  | { type: 'SET_TOOL'; payload: UIState['tool'] }
  | { type: 'OPEN_OBJECT_DETAILS' }
  | { type: 'CLOSE_OBJECT_DETAILS' }
  | { type: 'SET_PAGE'; payload: number }
  | { type: 'SET_SCALE'; payload: number }
  | { type: 'SET_SCROLL'; payload: { x: number; y: number } }
  | { type: 'IMPORT_PROJECT'; payload: Partial<EditorState> }
  | { type: 'REORDER_LAYERS'; payload: { sourceIndex: number; destinationIndex: number } }
  /** Moves objects in the list (and so in drawing order) before `beforeId`, or to the end of `layerId`'s objects when null; they join `layerId`. */
  | { type: 'MOVE_OBJECTS_IN_LIST'; payload: { ids: string[]; layerId: string; beforeId: string | null } }
  | { type: 'COPY_OBJECT' }
  | { type: 'PASTE_OBJECT'; payload?: { x: number; y: number; isIncremental?: boolean } }
  | { type: 'SET_AUTO_NUMBERING'; payload: Partial<DocumentState['autoNumbering']> }
  | { type: 'INCREMENT_COUNTER' }
  | { type: 'SET_EXPORT_SETTINGS'; payload: Partial<DocumentState['exportSettings']> }
  | { type: 'SET_MEASURE_CALIBRATION'; payload: MeasureCalibration | null }
  /**
   * Sets the cables of objects and makes them the default for each object's device type —
   * unless `keepDefaults` (a one-off count on one device, e.g. set in the field on the phone).
   */
  | { type: 'SET_OBJECT_CABLES'; payload: { ids: string[]; cables: CableSpec[]; keepDefaults?: boolean } }
  | { type: 'SET_LV_SETTINGS'; payload: Partial<Omit<LvSettings, 'cableDefaults'>> }
  | { type: 'ADD_CABLE_ROUTE'; payload: CableRoute }
  | { type: 'DELETE_CABLE_ROUTE'; payload: string }
  | { type: 'SET_CABLE_ROUTE_RACK'; payload: { id: string; rackId: string | undefined } }
  | { type: 'SET_ROUTE_RACK'; payload: UIState['routeRackId'] }
  | { type: 'SELECT_CABLE_ROUTE'; payload: string | null }
  | { type: 'TOGGLE_CABLE_ROUTES' }
  | { type: 'ADD_JUMPER'; payload: { fromId: string; jumper: Jumper } }
  | { type: 'UPDATE_JUMPER'; payload: { fromId: string; id: string; updates: Partial<Jumper> } }
  | { type: 'DELETE_JUMPER'; payload: { fromId: string; id: string } }
  /** The same change on several jumpers ("Mark all pulled") — one undo step. */
  | { type: 'UPDATE_JUMPERS'; payload: { jumpers: { fromId: string; id: string }[]; updates: Partial<Jumper> } }
  | { type: 'TOGGLE_JUMPERS' }
  | { type: 'SET_JUMPER_FILTER'; payload: JumperType[] }
  | { type: 'SET_JUMPER_DRAFT'; payload: UIState['jumperDraft'] }
  | { type: 'SELECT_JUMPER'; payload: string | null }
  | { type: 'SET_JUMPER_CABLES'; payload: JumperCable[] }
  | { type: 'TOGGLE_CAMERA_COVERAGE' }
  /** A technician's starting view: coloured by status, no camera coverage, no cable routes. */
  | { type: 'APPLY_TECH_VIEW_DEFAULTS' }
  | { type: 'TOGGLE_COVERAGE_SOLID' }
  | { type: 'TOGGLE_MOUNT_HEIGHTS' }
  | { type: 'SET_TECH_REQUEST_DRAFT'; payload: { objectId: string; changes: RequestChanges } | null }
  | { type: 'SET_TECH_EDIT'; payload: string | null }
  /**
   * Changes from the server, not undoable: 'patch' replaces the given objects (an op's result),
   * 'fieldwork' takes only comments / photos / requests and newer statuses / label positions
   * (a PM's poll), 'sync' takes the whole plan (a technician's poll — they never save it).
   */
  | { type: 'APPLY_REMOTE'; payload: { mode: 'patch' | 'fieldwork' | 'sync'; objects: EditorObject[]; doc?: Partial<Pick<DocumentState, 'layers' | 'cableRoutes' | 'lvSettings' | 'measureCalibration' | 'exportSettings'>> } }
  /**
   * Others' saves merged into this plan (see merge-state): `doc` is the merged plan; `base` / `remote`
   * rebase the undo history the same way, so undoing an own edit does not bring back others' old values.
   */
  | { type: 'APPLY_REMOTE_MERGE'; payload: { doc: SyncedDoc; base: SyncedDoc; remote: SyncedDoc } }
  | { type: 'SET_CABLE_SUMMARY_OPEN'; payload: boolean }
  | { type: 'ADD_CUSTOM_ICON'; payload: { id: string; url: string; name: string } }
  | { type: 'DELETE_CUSTOM_ICON'; payload: string }
  /** Drops the legacy inline icons once they are in the shared library. */
  | { type: 'CLEAR_CUSTOM_ICONS' }
  | { type: 'SET_PDF_DIMENSIONS'; payload: { width: number; height: number } }
  | { type: 'ADD_OBJECT_PHOTO'; payload: { id: string; photoDataUrl: string } }
  | { type: 'REMOVE_OBJECT_PHOTO'; payload: { id: string; index: number } }
  | { type: 'TOGGLE_STATUS_COLORS' }
  | { type: 'SET_LOCAL_LABEL_OFFSET'; payload: { id: string; offset: { x: number; y: number } } }
  | { type: 'SET_IMPORTING'; payload: boolean }
  | { type: 'SET_EXPORT_STEP'; payload: UIState['exportStep'] }
  | { type: 'SET_PLACEMENT'; payload: CameraPlacement | null }
  /** Auto-placed cameras in one undo step: adds them, sets the areas' cameras, removes replaced ones. */
  | { type: 'APPLY_CAMERA_PLACEMENT'; payload: { cameras: EditorObject[]; areaCameras: Record<string, string[]>; removeIds: string[] } }
  | { type: 'RESET_EDITOR' }
  | { type: 'SET_FILL_SETTINGS'; payload: Partial<Pick<UIState, 'fillColor' | 'fillOpacity'>> }
  | { type: 'SET_WALL_SETTINGS'; payload: Partial<Pick<UIState, 'wallStraight' | 'wallSnap'>> }
  | { type: 'SET_DRAW_SETTINGS'; payload: Partial<Pick<UIState, 'drawColor' | 'drawStrokeWidth' | 'drawStraight'>> }
  | { type: 'SET_IPAD_MODE'; payload: boolean }
  | { type: 'SET_STYLUS_ONLY'; payload: boolean }
  | { type: 'SET_MEASURE_TAPE'; payload: UIState['measureTape'] }
  | { type: 'SET_PATH_MEASURE'; payload: UIState['pathMeasure'] }
  | { type: 'SET_SNAP_ENABLED'; payload: boolean }
  /** Adds a paint-bucket fill to the Colors layer (created if missing). Re-filling the same area replaces it. */
  | { type: 'ADD_FILL'; payload: { object: EditorObject; newLayerId: string } };
