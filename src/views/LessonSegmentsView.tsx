import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import Breadcrumbs from "../components/Breadcrumbs";
import LessonPreviewPlayer, { type LessonPreviewPlayerHandle } from "../components/LessonPreviewPlayer";
import LessonScript from "../components/LessonScript";
import VoicePanel, { type LessonVoiceState } from "../components/VoicePanel";
import { buildVoiceLines } from "../lib/voice-script";
import type { WordTranscriptHandle } from "../components/WordTranscript";
import { useVideoProgress } from "../hooks/useVideoProgress";
import { displayWordTexts, findPauses, formatLength, spreadEditedText, wordsInRange } from "../lib/transcript-words";
import { scriptBlocks, totalLength, type Range } from "../lib/lesson-cuts";
import SourceVideoPreview from "../components/SourceVideoPreview";
import RegionsPanel, { useRegionEditor } from "../components/RegionsPanel";
import IntroOutroBlock, { useLessonSlides } from "../components/IntroOutroPanel";
import CropPanel, { useCropEditor } from "../components/CropPanel";
import type { PreviewRegion } from "../components/RegionLayers";
import { basename } from "./ProjectDetailView";
import {
  addFrameOverlay,
  addLessonSegment,
  applyLessonSegmentEdit,
  deleteFrameOverlay,
  deleteLessonSegment,
  fetchWordTimestamps,
  getLessonVoice,
  getProject,
  getVideo,
  isVideoOverlayPath,
  listFrameOverlays,
  listLessonSegments,
  listLessons,
  listTranscriptSegments,
  listTranscriptWords,
  previewLessonSegmentEdit,
  queueExport,
  reorderLessonSegments,
  replaceLessonSegments,
  setTranscriptWordTexts,
  splitLesson,
  updateFrameOverlay,
  updateLesson,
  updateLessonSegment,
  VIDEO_OVERLAY_EXTENSIONS,
  type FrameOverlay,
  type Lesson,
  type LessonSegment,
  type LessonSegmentRange,
  type Project,
  type TranscriptSegment,
  type TranscriptWord,
  type Video,
} from "../db";
import { formatTimestamp, formatTimestampMs, parseTimestampMs } from "../lib/timestamp";
import {
  segmentOffsets as computeSegmentOffsets,
  rewriteFinalTimestampsToSource,
  virtualRangeToSourceRanges,
} from "../lib/timeline";
import { getSegmentDiffBadgeClassName } from "../lib/badge-variants";
import { ChevronDown, ChevronUp, Pencil, Trash2 } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

/** Floating-point tolerance for comparing a proposed range against a current
 * one — segment bounds round-trip through JSON/the AI response, so an exact
 * `===` would flag a segment the model echoed back unchanged as "trimmed"
 * over a rounding fraction of a second. */
const RANGE_MATCH_EPSILON_SECS = 0.01;

type EditorTab = "script" | "segments" | "overlays" | "shapes" | "crop" | "introOutro" | "voice";

const PREVIEW_WIDTH_KEY = "coursecut.lessonEditor.previewWidth";
const MIN_PREVIEW_WIDTH_PX = 280;
const MIN_TABS_WIDTH_PX = 360;

const EDITOR_TABS: { id: EditorTab; label: string }[] = [
  { id: "script", label: "Script" },
  { id: "segments", label: "Segments" },
  { id: "overlays", label: "Overlays" },
  { id: "shapes", label: "Blur & cover" },
  { id: "crop", label: "Crop" },
  { id: "introOutro", label: "Intro/Outro" },
  { id: "voice", label: "AI voice" },
];

/** Short example instructions the floating AI input cycles through as its
 * placeholder while empty — kept to single, concrete asks rather than the
 * old one-line "e.g. ... or ... or ..." list, which no longer fits the
 * pill's shorter, single-line resting height. */
const AI_INSTRUCTION_PLACEHOLDERS = [
  "Cut the part about pricing",
  "Split at 12:30",
  "Trim everything after 4:15",
  "Remove the intro",
];

function rangesApproximatelyEqual(a: LessonSegmentRange, b: LessonSegmentRange): boolean {
  return (
    Math.abs(a.start - b.start) < RANGE_MATCH_EPSILON_SECS &&
    Math.abs(a.end - b.end) < RANGE_MATCH_EPSILON_SECS
  );
}

function rangesOverlap(a: LessonSegmentRange, b: LessonSegmentRange): boolean {
  return a.start < b.end && b.start < a.end;
}

type SegmentDiffKind = "unchanged" | "trimmed" | "new";

interface SegmentDiffRow extends LessonSegmentRange {
  kind: SegmentDiffKind;
}

/** A first-cut, straightforward interval comparison between `current` (the
 * lesson's real segments, always the left side of the diff — never the
 * pre-refine proposal) and `proposed` (what would land if Apply is
 * clicked): each proposed range is exact-match "unchanged", overlapping-
 * but-different-bounds "trimmed", or no-overlap-with-anything-current
 * "new"; each current range with no overlap in `proposed` is "removed". Not
 * a full diff algorithm — see `docs/lesson-ai-edit-plan.md`. */
function diffProposedSegments(
  current: LessonSegmentRange[],
  proposed: LessonSegmentRange[],
): { proposedRows: SegmentDiffRow[]; removed: LessonSegmentRange[] } {
  const proposedRows = proposed.map((range) => {
    let kind: SegmentDiffKind = "new";
    if (current.some((existing) => rangesApproximatelyEqual(existing, range))) {
      kind = "unchanged";
    } else if (current.some((existing) => rangesOverlap(existing, range))) {
      kind = "trimmed";
    }
    return { ...range, kind };
  });
  const removed = current.filter(
    (existing) =>
      !proposed.some(
        (range) => rangesApproximatelyEqual(existing, range) || rangesOverlap(existing, range),
      ),
  );
  return { proposedRows, removed };
}

/** A video overlay file's length in seconds, read from its metadata in the
 * webview (rounded to 0.1s), or 3 when it can't be read. Local only. */
function clipDuration(path: string): Promise<number> {
  return new Promise((resolve) => {
    const probe = document.createElement("video");
    const done = (seconds: number) => {
      probe.removeAttribute("src");
      probe.load();
      resolve(seconds);
    };
    probe.preload = "metadata";
    probe.onloadedmetadata = () =>
      done(Number.isFinite(probe.duration) && probe.duration > 0 ? Math.round(probe.duration * 10) / 10 || 0.1 : 3);
    probe.onerror = () => done(3);
    probe.src = convertFileSrc(path);
  });
}

/** "Video" tag in front of a video overlay's file name. */
function OverlayKindTag({ path }: { path: string }) {
  if (!isVideoOverlayPath(path)) return null;
  return (
    <Badge variant="secondary" className="mr-1.5 px-1 py-0 text-[10px]">
      Video
    </Badge>
  );
}

/** One just-picked, not-yet-saved image overlay in the multi-select "Insert
 * image" batch — `id` is a client-side-only key (not a DB id) so each row's
 * start/duration inputs and per-row remove/error state can be tracked
 * independently before submit. */
interface PendingOverlayDraft {
  id: string;
  imagePath: string;
  startDraft: string;
  durationDraft: string;
  scalePercentDraft: string;
  xPercentDraft: string;
  yPercentDraft: string;
  error: string | null;
}

/** One entry on this page's undo/redo stack — covers every segment-mutating
 * action (bound edits, trim, split, delete, reorder, add, AI-applied edits),
 * via `applySegmentSnapshot` rather than a bespoke inverse per action (title/
 * summary edits aren't covered — those aren't "segment edits", and are
 * cheap to just retype). */
interface UndoableAction {
  undo: () => Promise<void>;
  redo: () => Promise<void>;
}

/** Reconciles `lessonId`'s actual DB segments to exactly match
 * `targetRanges` (order included), returning the resulting rows — the
 * shared restore primitive behind every undo/redo step on this page, so a
 * single generic function covers bound edits, trim, split, delete, reorder,
 * add, and AI-applied edits alike instead of a bespoke inverse per action.
 *
 * Reconciles by index rather than by identity: the first
 * `min(current.length, targetRanges.length)` existing rows are updated in
 * place to the corresponding target range, any current rows beyond that are
 * deleted, and any extra target ranges are appended fresh — then a single
 * reorder call fixes the final sequence. Updating in place before deleting
 * means the segment count never drops to zero mid-restore even when
 * `current.length > targetRanges.length`, which matters because deleting a
 * lesson's *last* segment deletes the lesson itself (see
 * `deleteLessonSegment`) — a fate this function must never trigger as a
 * side effect of an undo/redo step. Restored rows get fresh ids where
 * appended; nothing on this page keys off a segment's id across an
 * undo/redo boundary, so that's fine. */
async function applySegmentSnapshot(
  lessonId: string,
  targetRanges: LessonSegmentRange[],
): Promise<LessonSegment[]> {
  // One transaction on the Rust side, so an undo or a Script cut that
  // rewrites many rows can't be left half done.
  return replaceLessonSegments(
    lessonId,
    targetRanges.map((range) => ({ start: range.start, end: range.end })),
  );
}

interface LessonSegmentsViewProps {
  projectId: string;
  videoId: string;
  lessonId: string;
  onNavigateHome: () => void;
  onNavigateProject: () => void;
  onNavigateTranscript: () => void;
  // Also this stage's "go back" affordance (via the "Lessons" breadcrumb) —
  // and where a segment delete that takes the whole lesson down with it
  // sends the user, since there's nothing left here to edit.
  onNavigateLessons: () => void;
}

/** A single lesson's own segment-editing page — split out of `LessonCard`
 * (see the conversation that led here) because expanding that editing UI
 * inline in the lesson grid meant breaking the card out to the full grid
 * row width, which read as broken/ugly. This page is a fresh mount per
 * visit (no state shared with the grid view), so every mutation here just
 * refetches this lesson's own segments locally — nothing needs to reach
 * back into `LessonEditorView`'s state. */
export default function LessonSegmentsView({
  projectId,
  videoId,
  lessonId,
  onNavigateHome,
  onNavigateProject,
  onNavigateTranscript,
  onNavigateLessons,
}: LessonSegmentsViewProps) {
  const [project, setProject] = useState<Project | null>(null);
  const [video, setVideo] = useState<Video | null>(null);
  const [lesson, setLesson] = useState<Lesson | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [segments, setSegments] = useState<LessonSegment[]>([]);
  const [segmentsLoading, setSegmentsLoading] = useState(false);
  const [segmentsError, setSegmentsError] = useState<string | null>(null);

  // Still-image overlays for *this lesson* (`frame_overlays` is lesson-
  // scoped since `0009_frame_overlay_lesson_scoped.sql` — `start`/`end` are
  // virtual, stitched-lesson seconds, same coordinate space as
  // `LessonPreviewPlayer`'s own scrubber), for export-time compositing
  // only. `pendingOverlays` holds zero or more just-picked files (multi-
  // select), each with its own editable start/duration draft, none yet
  // written to the DB until "Add" submits the batch (one `addFrameOverlay`
  // call per row, so a user can drop several images at several different
  // timestamps in one picker trip). `editingOverlay` is the *saved* overlay
  // currently open for in-place editing (mutually exclusive with adding new
  // ones, for simplicity) — see `handleStartEditOverlay`/`handleSaveEditOverlay`.
  const [overlays, setOverlays] = useState<FrameOverlay[]>([]);
  const [overlaysLoading, setOverlaysLoading] = useState(false);
  const [overlaysError, setOverlaysError] = useState<string | null>(null);
  const [pendingOverlays, setPendingOverlays] = useState<PendingOverlayDraft[]>([]);
  const [overlayFormBusy, setOverlayFormBusy] = useState(false);
  const [editingOverlay, setEditingOverlay] = useState<PendingOverlayDraft | null>(null);

  // The lesson's summary is only editable here now (not on the grid
  // tile) — same draft-then-commit-on-blur pattern used for the segment
  // start/end fields below, just a single field rather than one per row.
  const [summaryDraft, setSummaryDraft] = useState<string | undefined>(undefined);
  const [summaryBusy, setSummaryBusy] = useState(false);

  // Same draft-then-commit-on-blur pattern as the summary above — the title
  // is only editable here, not on the grid tile.
  const [titleDraft, setTitleDraft] = useState<string | undefined>(undefined);
  const [titleBusy, setTitleBusy] = useState(false);

  // Title and summary render as static text with a pencil affordance;
  // clicking it swaps in the draft input/textarea from above. Separate from
  // `titleDraft`/`summaryDraft` being defined (which only tracks "has this
  // been typed into") so a blur-triggered commit can also close edit mode.
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [isEditingSummary, setIsEditingSummary] = useState(false);

  // Real (source-file) current time, mirrored up from either preview player
  // — used for "at playhead" trim/split, which operate on the real time,
  // not `LessonPreviewPlayer`'s own virtual stitched-timeline one.
  const [currentTime, setCurrentTime] = useState(0);
  // Same real-time coordinate, but mirrored up only from the final
  // (`LessonPreviewPlayer`) side — used solely to highlight which segment is
  // currently playing in the list below. Kept separate from `currentTime`
  // (shared with the source player) so scrubbing the *original* recording
  // doesn't imply a segment is "playing" in the final, stitched video.
  const [finalVideoTime, setFinalVideoTime] = useState(0);
  // The Final video panel's own *virtual* (stitched-lesson) playhead
  // position — 0 at the very start of this lesson's output, regardless of
  // where that content originally sat in the source recording. This is the
  // coordinate space `frame_overlays.start`/`.end` are stored in, so a
  // freshly-inserted overlay's default Start is anchored to this, not
  // `finalVideoTime` (which is real/source time).
  const [finalVirtualTime, setFinalVirtualTime] = useState(0);
  // Shape layers (`lesson_regions`), on the same virtual timeline as
  // the image overlays — see `RegionsPanel`.
  const regionEditor = useRegionEditor(lessonId, finalVirtualTime);
  // Intro/outro slides (`lesson_slides`), edited in the Image overlays
  // section and shown by the Final video preview. Title cards are rendered
  // at the video's own pixel size, reported by that preview.
  const slidesState = useLessonSlides(lessonId);
  const [videoSize, setVideoSize] = useState<{ width: number; height: number } | null>(null);
  // The same regions mapped onto source seconds for the Original video
  // preview, one entry per lesson segment a region overlaps.
  const sourcePreviewRegions = useMemo<PreviewRegion[]>(
    () =>
      regionEditor.previewRegions.flatMap((region) =>
        virtualRangeToSourceRanges(segments, region.start, region.end).map((range, index) => ({
          ...region,
          id: `${region.id}-${index}`,
          start: range.start,
          end: range.end,
        })),
      ),
    [regionEditor.previewRegions, segments],
  );

  // Draft values for the per-segment start/end numeric inputs, keyed by
  // segment id — same draft-then-commit-on-blur pattern as the summary
  // field above (and the lesson title on the grid tile).
  const [startDrafts, setStartDrafts] = useState<Record<string, string>>({});
  const [endDrafts, setEndDrafts] = useState<Record<string, string>>({});

  // Per-segment in-flight guard, same defensive pattern as
  // `LessonEditorView`'s busy-id sets.
  const [segmentBusyIds, setSegmentBusyIds] = useState<Set<string>>(new Set());

  // Undo/redo stack for segment edits (see `UndoableAction` above for scope).
  const [undoStack, setUndoStack] = useState<UndoableAction[]>([]);
  const [redoStack, setRedoStack] = useState<UndoableAction[]>([]);

  // Which segment (if any) is pending delete confirmation — a single shared
  // `AlertDialog` driven by this state, same pattern as `HomeView`'s
  // `pendingDelete` / `ProjectDetailView`'s `pendingRemove`, rather than one
  // dialog per row.
  const [pendingDeleteSegment, setPendingDeleteSegment] = useState<LessonSegment | null>(null);

  // Queuing this lesson's own export — same folder-picker-then-queue flow
  // as `LessonEditorView`'s per-lesson Export button; viewing/managing the
  // queue itself (progress, pause/resume/cancel/retry) lives entirely in
  // `ExportHistoryView`.
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  // Per-lesson AI segment edit (`docs/lesson-ai-edit-plan.md`) — the free-
  // text prompt box below and its old-vs-new review popup. `proposedSegments`
  // non-null means the popup is open; `aiPreviewBusy` covers both the main
  // box's initial preview and the popup's "Update proposal" refine (same
  // call shape), `aiApplyBusy` is separate so the popup's own buttons can
  // disable independently of the outer prompt box.
  const [aiInstruction, setAiInstruction] = useState("");
  // Which timeline the timestamps typed into the floating prompt refer to.
  // "original" is the source recording (the backend's only timeline, so
  // instructions pass through untouched); "final" is the stitched lesson the
  // right-hand player shows, and gets converted before being sent — see
  // `rewriteFinalTimestampsToSource`. Deliberately not persisted: it resets
  // to the safe default on every visit rather than silently reinterpreting a
  // later instruction from a choice made minutes ago.
  const [promptTimeline, setPromptTimeline] = useState<"original" | "final">("original");
  const [aiPreviewBusy, setAiPreviewBusy] = useState(false);
  const [aiApplyBusy, setAiApplyBusy] = useState(false);
  const [proposedSegments, setProposedSegments] = useState<LessonSegmentRange[] | null>(null);
  const [refineInstruction, setRefineInstruction] = useState("");

  // Cycles the floating AI input's placeholder through a few short examples
  // while it's empty, so the one-line hint doesn't have to fit every example
  // at once. Pauses (via the `aiInstruction !== ""` effect guard below) once
  // the user starts typing.
  const [aiPlaceholderIndex, setAiPlaceholderIndex] = useState(0);

  // --- Script tab (docs/text-editing-plan.md, "Per-lesson cuts") ---
  // Removing words cuts them out of this lesson's segments, so the
  // segments are the only edit state: preview, export and undo already
  // follow them. Word timings are read-only here.
  const [transcriptSegments, setTranscriptSegments] = useState<TranscriptSegment[]>([]);
  const [words, setWords] = useState<TranscriptWord[]>([]);
  const [fetchingWords, setFetchingWords] = useState(false);
  // The AI voice made for this lesson in this visit, and whether the Final
  // video plays it instead of the recording.
  const [lessonVoice, setLessonVoice] = useState<LessonVoiceState | null>(null);
  const [listenToVoice, setListenToVoice] = useState(false);
  const [tab, setTab] = useState<EditorTab>("script");
  const [playerView, setPlayerView] = useState<"final" | "original">("final");

  // Width of the video column, set by dragging the divider (null = the
  // default 42%). Remembered per viewer in localStorage.
  const editorGridRef = useRef<HTMLDivElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const [previewWidth, setPreviewWidth] = useState<number | null>(() => {
    try {
      const saved = Number(localStorage.getItem(PREVIEW_WIDTH_KEY));
      return saved > 0 ? saved : null;
    } catch {
      return null;
    }
  });
  const clampPreviewWidth = useCallback((width: number) => {
    const total = editorGridRef.current?.getBoundingClientRect().width ?? 1200;
    return Math.round(Math.min(Math.max(width, MIN_PREVIEW_WIDTH_PX), total - MIN_TABS_WIDTH_PX));
  }, []);
  const savePreviewWidth = useCallback((width: number | null) => {
    setPreviewWidth(width);
    try {
      if (width === null) localStorage.removeItem(PREVIEW_WIDTH_KEY);
      else localStorage.setItem(PREVIEW_WIDTH_KEY, String(width));
    } catch {
      // Storage unavailable: the width just isn't remembered.
    }
  }, []);
  const handleDividerPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const grid = editorGridRef.current;
      if (!grid || event.button !== 0) return;
      event.preventDefault();
      const divider = event.currentTarget;
      divider.setPointerCapture(event.pointerId);
      const right = grid.getBoundingClientRect().right;
      let latest = previewWidth;
      const onMove = (move: PointerEvent) => {
        latest = clampPreviewWidth(right - move.clientX - 6);
        setPreviewWidth(latest);
      };
      const onUp = () => {
        divider.removeEventListener("pointermove", onMove);
        divider.removeEventListener("pointerup", onUp);
        divider.removeEventListener("pointercancel", onUp);
        if (latest !== null) savePreviewWidth(latest);
      };
      divider.addEventListener("pointermove", onMove);
      divider.addEventListener("pointerup", onUp);
      divider.addEventListener("pointercancel", onUp);
    },
    [previewWidth, clampPreviewWidth, savePreviewWidth],
  );
  const { progress: videoProgressMap, clearProgress } = useVideoProgress();
  const lessonPlayerRef = useRef<LessonPreviewPlayerHandle>(null);
  const scriptRef = useRef<WordTranscriptHandle>(null);
  const pauses = useMemo(() => findPauses(words), [words]);
  const pausesByWordId = useMemo(() => new Map(pauses.map((p) => [p.afterWordId, p])), [pauses]);

  // The lesson's saved AI voice, if any (made in an earlier visit).
  useEffect(() => {
    let cancelled = false;
    setLessonVoice(null);
    setListenToVoice(false);
    getLessonVoice(lessonId)
      .then((saved) => {
        if (!cancelled && saved) {
          setLessonVoice({ track: saved.track, signature: saved.signature, useInExport: saved.use_in_export });
        }
      })
      .catch(() => {
        // No saved voice to show; Generate still works.
      });
    return () => {
      cancelled = true;
    };
  }, [lessonId]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    Promise.all([
      getProject(projectId),
      getVideo(videoId),
      listLessons(videoId),
      listTranscriptSegments(videoId),
      listTranscriptWords(videoId),
    ])
      .then(([projectRow, videoRow, lessonRows, transcriptRows, wordRows]) => {
        if (cancelled) return;
        setProject(projectRow);
        setVideo(videoRow);
        setLesson(lessonRows.find((row) => row.id === lessonId) ?? null);
        setTranscriptSegments(transcriptRows);
        setWords(wordRows);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, videoId, lessonId]);

  const fetchSegments = useCallback(async () => {
    setSegmentsLoading(true);
    setSegmentsError(null);
    try {
      setSegments(await listLessonSegments(lessonId));
    } catch (err) {
      setSegmentsError(err instanceof Error ? err.message : String(err));
    } finally {
      setSegmentsLoading(false);
    }
  }, [lessonId]);

  useEffect(() => {
    void fetchSegments();
  }, [fetchSegments]);

  const fetchOverlays = useCallback(async () => {
    setOverlaysLoading(true);
    setOverlaysError(null);
    try {
      setOverlays(await listFrameOverlays(lessonId));
    } catch (err) {
      setOverlaysError(err instanceof Error ? err.message : String(err));
    } finally {
      setOverlaysLoading(false);
    }
  }, [lessonId]);

  useEffect(() => {
    void fetchOverlays();
  }, [fetchOverlays]);

  // Opens the OS file picker scoped to still images, multi-select enabled,
  // then opens one inline start/duration row per picked file below "Insert
  // image" — nothing is written to the DB until the batch submit
  // (`handleAddPendingOverlays`). Default starts are anchored to
  // `finalVirtualTime` — the Final video panel's own *virtual* playhead
  // position (0 at the start of this lesson's stitched output), matching
  // the coordinate space overlays are now stored in — then staggered 3s
  // apart so multiple images don't land on the exact same timestamp by
  // default; each row remains individually editable before submit.
  //
  // Videos (`kind === "video"`) go through the same batch: a clip's default
  // duration is its own length (3s if it can't be read), and the next
  // clip's default start follows on after it.
  const handlePickOverlayImage = useCallback(async (kind: "image" | "video" = "image") => {
    setOverlaysError(null);
    try {
      const picked = await open({
        multiple: true,
        filters:
          kind === "video"
            ? [{ name: "Videos", extensions: VIDEO_OVERLAY_EXTENSIONS }]
            : [{ name: "Images", extensions: ["png", "jpg", "jpeg"] }],
      });
      if (!picked || picked.length === 0) return;
      setEditingOverlay(null);
      const durations = await Promise.all(
        picked.map((path) => (kind === "video" ? clipDuration(path) : Promise.resolve(3))),
      );
      let nextStart = finalVirtualTime;
      const drafts: PendingOverlayDraft[] = picked.map((path, index) => ({
        id: crypto.randomUUID(),
        imagePath: path,
        startDraft: formatTimestampMs((nextStart += index === 0 ? 0 : durations[index - 1])),
        durationDraft: String(durations[index]),
        scalePercentDraft: "100",
        xPercentDraft: "50",
        yPercentDraft: "50",
        error: null,
      }));
      setPendingOverlays((prev) => [...prev, ...drafts]);
    } catch (err) {
      setOverlaysError(err instanceof Error ? err.message : String(err));
    }
  }, [finalVirtualTime]);

  const handleCancelOverlayForm = useCallback(() => {
    setPendingOverlays([]);
  }, []);

  const handleRemovePendingOverlay = useCallback((id: string) => {
    setPendingOverlays((prev) => prev.filter((draft) => draft.id !== id));
  }, []);

  const handlePendingOverlayFieldChange = useCallback(
    (id: string, field: "startDraft" | "durationDraft" | "scalePercentDraft" | "xPercentDraft" | "yPercentDraft", value: string) => {
      setPendingOverlays((prev) =>
        prev.map((draft) => (draft.id === id ? { ...draft, [field]: value, error: null } : draft)),
      );
    },
    [],
  );

  // ▲/▼ nudge for a pending row's Start field, same 10ms step as the
  // segment Start/End editor's spinner (`BOUND_STEP_SECONDS`, defined below
  // — inlined here rather than referenced, since this callback is declared
  // above that `const`). No DB write here (unlike `adjustSegmentBound`),
  // just updates the local draft, since nothing is persisted until the
  // whole batch submits.
  const handleNudgePendingOverlayStart = useCallback((id: string, direction: 1 | -1) => {
    setPendingOverlays((prev) =>
      prev.map((draft) => {
        if (draft.id !== id) return draft;
        const current = parseTimestampMs(draft.startDraft) ?? 0;
        const next = Math.max(0, current + direction * 0.01);
        return { ...draft, startDraft: formatTimestampMs(next), error: null };
      }),
    );
  }, []);

  // Submits every pending row as its own `addFrameOverlay` call (sequential,
  // not parallel, to avoid hammering the single SQLite connection with a
  // burst of concurrent writes). A row that fails validation or the IPC call
  // keeps its place in the batch with its own error message so the user can
  // fix just that row and resubmit, rather than the whole batch being
  // silently dropped or retried from scratch.
  const handleAddPendingOverlays = useCallback(async () => {
    if (pendingOverlays.length === 0 || overlayFormBusy) return;
    setOverlayFormBusy(true);
    const remaining: PendingOverlayDraft[] = [];
    try {
      for (const draft of pendingOverlays) {
        const start = parseTimestampMs(draft.startDraft);
        if (start === null) {
          remaining.push({ ...draft, error: "Start must be in hh:mm:ss:fff format." });
          continue;
        }
        const duration = Number(draft.durationDraft);
        if (!(duration > 0)) {
          remaining.push({ ...draft, error: "Duration must be greater than 0." });
          continue;
        }
        const scalePercent = Number(draft.scalePercentDraft);
        if (!(scalePercent > 0 && scalePercent <= 100)) {
          remaining.push({ ...draft, error: "Scale must be greater than 0 and at most 100%." });
          continue;
        }
        const xPercent = Number(draft.xPercentDraft);
        const yPercent = Number(draft.yPercentDraft);
        if (!(xPercent >= 0 && xPercent <= 100 && yPercent >= 0 && yPercent <= 100)) {
          remaining.push({ ...draft, error: "X and Y must be between 0 and 100." });
          continue;
        }
        try {
          await addFrameOverlay(lessonId, draft.imagePath, start, start + duration, scalePercent, xPercent, yPercent);
        } catch (err) {
          remaining.push({ ...draft, error: err instanceof Error ? err.message : String(err) });
        }
      }
      setPendingOverlays(remaining);
      await fetchOverlays();
    } finally {
      setOverlayFormBusy(false);
    }
  }, [pendingOverlays, overlayFormBusy, fetchOverlays, lessonId]);

  const handleDeleteOverlay = useCallback(async (id: string) => {
    setOverlaysError(null);
    try {
      await deleteFrameOverlay(id);
      setOverlays((prev) => prev.filter((overlay) => overlay.id !== id));
      setEditingOverlay((prev) => (prev?.id === id ? null : prev));
    } catch (err) {
      setOverlaysError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  // Opens the in-place edit form for a *saved* overlay, pre-filled from its
  // current values — mutually exclusive with the "Insert image" batch form
  // (clears any pending new-image drafts), since showing both at once would
  // be confusing about which "Add"/"Save" applies to what.
  const handleStartEditOverlay = useCallback((overlay: FrameOverlay) => {
    setPendingOverlays([]);
    setOverlaysError(null);
    setEditingOverlay({
      id: overlay.id,
      imagePath: overlay.image_path,
      startDraft: formatTimestampMs(overlay.start),
      durationDraft: (overlay.end - overlay.start).toString(),
      scalePercentDraft: overlay.scale_percent.toString(),
      xPercentDraft: overlay.x_percent.toString(),
      yPercentDraft: overlay.y_percent.toString(),
      error: null,
    });
  }, []);

  const handleCancelEditOverlay = useCallback(() => {
    setEditingOverlay(null);
  }, []);

  const handleEditOverlayFieldChange = useCallback(
    (field: "startDraft" | "durationDraft" | "scalePercentDraft" | "xPercentDraft" | "yPercentDraft", value: string) => {
      setEditingOverlay((prev) => (prev ? { ...prev, [field]: value, error: null } : prev));
    },
    [],
  );

  const handleNudgeEditOverlayStart = useCallback((direction: 1 | -1) => {
    setEditingOverlay((prev) => {
      if (!prev) return prev;
      const current = parseTimestampMs(prev.startDraft) ?? 0;
      const next = Math.max(0, current + direction * 0.01);
      return { ...prev, startDraft: formatTimestampMs(next), error: null };
    });
  }, []);

  const handleSaveEditOverlay = useCallback(async () => {
    if (!editingOverlay || overlayFormBusy) return;
    const start = parseTimestampMs(editingOverlay.startDraft);
    if (start === null) {
      setEditingOverlay((prev) => (prev ? { ...prev, error: "Start must be in hh:mm:ss:fff format." } : prev));
      return;
    }
    const duration = Number(editingOverlay.durationDraft);
    if (!(duration > 0)) {
      setEditingOverlay((prev) => (prev ? { ...prev, error: "Duration must be greater than 0." } : prev));
      return;
    }
    const scalePercent = Number(editingOverlay.scalePercentDraft);
    if (!(scalePercent > 0 && scalePercent <= 100)) {
      setEditingOverlay((prev) =>
        prev ? { ...prev, error: "Scale must be greater than 0 and at most 100%." } : prev,
      );
      return;
    }
    const xPercent = Number(editingOverlay.xPercentDraft);
    const yPercent = Number(editingOverlay.yPercentDraft);
    if (!(xPercent >= 0 && xPercent <= 100 && yPercent >= 0 && yPercent <= 100)) {
      setEditingOverlay((prev) => (prev ? { ...prev, error: "X and Y must be between 0 and 100." } : prev));
      return;
    }
    setOverlayFormBusy(true);
    try {
      await updateFrameOverlay(editingOverlay.id, start, start + duration, scalePercent, xPercent, yPercent);
      setEditingOverlay(null);
      await fetchOverlays();
    } catch (err) {
      setEditingOverlay((prev) =>
        prev ? { ...prev, error: err instanceof Error ? err.message : String(err) } : prev,
      );
    } finally {
      setOverlayFormBusy(false);
    }
  }, [editingOverlay, overlayFormBusy, fetchOverlays]);

  // Best-effort parse of one overlay draft's fields into a live-preview
  // `FrameOverlay` shape — returns `null` for a draft that's currently
  // mid-edit/invalid (e.g. a half-typed Start), so an in-progress edit
  // simply doesn't show a preview yet rather than showing a wrong one.
  // `id`/`created_at` don't matter for preview purposes beyond being a
  // stable React key.
  const parseOverlayDraftForPreview = useCallback(
    (id: string, imagePath: string, draft: {
      startDraft: string;
      durationDraft: string;
      scalePercentDraft: string;
      xPercentDraft: string;
      yPercentDraft: string;
    }): FrameOverlay | null => {
      const start = parseTimestampMs(draft.startDraft);
      const duration = Number(draft.durationDraft);
      const scalePercent = Number(draft.scalePercentDraft);
      const xPercent = Number(draft.xPercentDraft);
      const yPercent = Number(draft.yPercentDraft);
      if (
        start === null ||
        !(duration > 0) ||
        !(scalePercent > 0 && scalePercent <= 100) ||
        !(xPercent >= 0 && xPercent <= 100) ||
        !(yPercent >= 0 && yPercent <= 100)
      ) {
        return null;
      }
      return {
        id,
        lesson_id: lessonId,
        image_path: imagePath,
        start,
        end: start + duration,
        scale_percent: scalePercent,
        x_percent: xPercent,
        y_percent: yPercent,
        created_at: "",
      };
    },
    [lessonId],
  );

  // What the Final video player actually renders/marks — the saved
  // `overlays` (minus whichever one is currently being edited, so its
  // stale saved values don't show alongside the live edit draft), plus a
  // live preview of the in-progress edit and every pending "Insert image"
  // draft. This is what makes the live preview show *before* "Add" is
  // clicked, not just after.
  const previewOverlays = useMemo(() => {
    const savedMinusEditing = overlays.filter((overlay) => overlay.id !== editingOverlay?.id);
    const editingPreview = editingOverlay
      ? parseOverlayDraftForPreview(editingOverlay.id, editingOverlay.imagePath, editingOverlay)
      : null;
    const pendingPreviews = pendingOverlays
      .map((draft) => parseOverlayDraftForPreview(draft.id, draft.imagePath, draft))
      .filter((overlay): overlay is FrameOverlay => overlay !== null);
    return [...savedMinusEditing, ...(editingPreview ? [editingPreview] : []), ...pendingPreviews];
  }, [overlays, editingOverlay, pendingOverlays, parseOverlayDraftForPreview]);

  const pushUndo = useCallback((action: UndoableAction) => {
    setUndoStack((prev) => [...prev, action]);
    // A fresh edit invalidates whatever was previously redoable.
    setRedoStack([]);
  }, []);

  // The lesson's crop (`lesson_crop`): each save is one step on this page's
  // undo stack.
  const cropEditor = useCropEditor(lessonId, pushUndo);
  const { flush: flushCrop, flushForUndo: flushCropForUndo } = cropEditor;

  // One segment-changing operation at a time (undo, redo, Script cuts, and
  // every edit through `withSegmentUndo`): each reads the current segments
  // and writes a new list, so two at once would work from stale data.
  const segmentOpBusyRef = useRef(false);
  const [segmentOpBusy, setSegmentOpBusy] = useState(false);
  const setOpBusy = useCallback((busy: boolean) => {
    segmentOpBusyRef.current = busy;
    setSegmentOpBusy(busy);
  }, []);
  // Edits wait their turn rather than being refused, so nothing a caller
  // did (an AI proposal applied, a typed time, Mark In/Out) is lost.
  // Undo/redo and Script cuts instead ignore input while busy, since a
  // queued second undo would pop a stale stack.
  const opChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const runExclusive = useCallback(
    <T,>(fn: () => Promise<T>): Promise<T> => {
      const run = opChainRef.current.then(async () => {
        setOpBusy(true);
        try {
          return await fn();
        } finally {
          setOpBusy(false);
        }
      });
      opChainRef.current = run.catch(() => undefined);
      return run;
    },
    [setOpBusy],
  );
  const handleUndo = useCallback(async () => {
    if (segmentOpBusyRef.current) return;
    // A crop change still waiting to save is the latest edit: save it as
    // its own step and undo that, leaving the rest of the stack alone. As a
    // fresh edit, it replaces whatever was redoable.
    try {
      const cropStep = await flushCropForUndo();
      if (cropStep) {
        await runExclusive(() => cropStep.undo());
        setRedoStack([cropStep]);
        return;
      }
    } catch (err) {
      setSegmentsError(err instanceof Error ? err.message : String(err));
      return;
    }
    const action = undoStack[undoStack.length - 1];
    if (!action) return;
    setUndoStack((prev) => prev.slice(0, -1));
    try {
      await runExclusive(() => action.undo());
      setRedoStack((prev) => [...prev, action]);
    } catch (err) {
      setSegmentsError(err instanceof Error ? err.message : String(err));
    }
  }, [undoStack, runExclusive, flushCropForUndo]);

  const handleRedo = useCallback(async () => {
    if (segmentOpBusyRef.current) return;
    // A crop change still waiting to save is a fresh edit, so nothing is
    // redoable after it: save it (its step clears the redo stack) instead.
    try {
      const cropStep = await flushCropForUndo();
      if (cropStep) {
        pushUndo(cropStep);
        return;
      }
    } catch (err) {
      setSegmentsError(err instanceof Error ? err.message : String(err));
      return;
    }
    const action = redoStack[redoStack.length - 1];
    if (!action) return;
    setRedoStack((prev) => prev.slice(0, -1));
    try {
      await runExclusive(() => action.redo());
      setUndoStack((prev) => [...prev, action]);
    } catch (err) {
      setSegmentsError(err instanceof Error ? err.message : String(err));
    }
  }, [redoStack, runExclusive, flushCropForUndo, pushUndo]);


  /** "Get word timings": one Whisper pass storing word timestamps for the
   * whole video (user-triggered only, since it's a paid call). */
  const handleFetchWords = useCallback(async () => {
    if (fetchingWords) return;
    setFetchingWords(true);
    clearProgress(videoId);
    try {
      setWords(await fetchWordTimestamps(videoId, 1));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setFetchingWords(false);
    }
  }, [fetchingWords, videoId, clearProgress]);

  /** Script tab "Edit" and AI voice line edits: corrects each group of
   * words' text, spread over them in order so each keeps its timing. One
   * undo step for all groups. Words whose shown text doesn't change are
   * left alone, so they don't read as edited. */
  const handleEditLines = useCallback(
    (edits: readonly { idxs: number[]; text: string }[]) => {
      const groups = edits
        .filter((edit) => edit.text.trim())
        .map((edit) => ({
          text: edit.text,
          words: edit.idxs.map((idx) => words[idx]).filter((word): word is TranscriptWord => word !== undefined),
        }))
        .filter((group) => group.words.length > 0);
      if (groups.length === 0) return;
      const selected = groups.flatMap((group) => group.words);
      // What each selected word shows now (punctuated by its sentence).
      const shown = new Map<number, string>();
      for (const segment of transcriptSegments) {
        if (!selected.some((word) => word.start >= segment.start && word.start < segment.end)) continue;
        const inSegment = wordsInRange(words, segment.start, segment.end);
        const texts = displayWordTexts(segment.text, inSegment);
        inSegment.forEach((word, i) => {
          if (!shown.has(word.idx)) shown.set(word.idx, texts[i]);
        });
      }
      const after: { id: string; text: string | null }[] = [];
      const before: { id: string; text: string | null }[] = [];
      for (const group of groups) {
        const parts = spreadEditedText(group.words.length, group.text);
        group.words.forEach((word, i) => {
          if (parts[i] === (shown.get(word.idx) ?? word.text)) return;
          after.push({ id: word.id, text: parts[i] });
          // An unedited word goes back to Whisper's text (not edited).
          before.push({ id: word.id, text: word.original_text === null ? null : word.text });
        });
      }
      if (after.length === 0) return;
      const merge = (rows: TranscriptWord[]) => {
        const byId = new Map(rows.map((row) => [row.id, row]));
        setWords((prev) => prev.map((word) => byId.get(word.id) ?? word));
      };
      runExclusive(async () => {
        merge(await setTranscriptWordTexts(videoId, after));
        pushUndo({
          undo: async () => merge(await setTranscriptWordTexts(videoId, before)),
          redo: async () => merge(await setTranscriptWordTexts(videoId, after)),
        });
      }).catch((err) => setSegmentsError(err instanceof Error ? err.message : String(err)));
    },
    [words, transcriptSegments, videoId, runExclusive, pushUndo],
  );
  const handleEditWords = useCallback(
    (idxs: number[], text: string) => handleEditLines([{ idxs, text }]),
    [handleEditLines],
  );

  // Length now, and before Script cuts: the cut gaps inside each script
  // block (see `scriptBlocks`) are what the Script tab shows as removed.
  const lessonLengthAfter = useMemo(() => totalLength(segments), [segments]);
  const lessonLength = useMemo(
    () => scriptBlocks(segments).reduce((sum, block) => sum + (block.end - block.start), 0),
    [segments],
  );

  const voiceLines = useMemo(
    () => (words.length > 0 ? buildVoiceLines(segments, transcriptSegments, words) : []),
    [segments, transcriptSegments, words],
  );

  // The Final player stays mounted (hidden) while Original shows, so its
  // ref is always there to seek.
  const handleScriptSeek = useCallback((time: number) => {
    setPlayerView("final");
    lessonPlayerRef.current?.seekToSource(time);
  }, []);
  const showPlayer = useCallback((view: "final" | "original") => {
    if (view === "original") lessonPlayerRef.current?.pause();
    setPlayerView(view);
  }, []);
  // The word highlight and auto-scroll only run while the Script tab shows.
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const lastFrameRef = useRef({ time: 0, playing: false });
  const handleFrameTime = useCallback((time: number, playing: boolean) => {
    lastFrameRef.current = { time, playing };
    if (tabRef.current === "script") scriptRef.current?.setPlayhead(time, playing);
  }, []);
  // Entering or leaving Script: bring its highlight up to date, and treat
  // it as paused while hidden so scrolling other tabs doesn't switch off
  // follow mode.
  useEffect(() => {
    const { time, playing } = lastFrameRef.current;
    scriptRef.current?.setPlayhead(time, tab === "script" && playing);
  }, [tab]);

  // ⌘Z / ⇧⌘Z (Ctrl on Windows) for this page's undo stack, outside text
  // fields (which keep their own undo).
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "z") return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      // Not under an open dialog (delete confirm, AI review), which works
      // from the current segments.
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      event.preventDefault();
      if (event.repeat) return;
      if (event.shiftKey) void handleRedo();
      else void handleUndo();
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [handleUndo, handleRedo]);

  // Placing overlays, drawing shapes and cropping happen on the Final video.
  const selectTab = useCallback((next: EditorTab) => {
    setTab(next);
    if (next === "overlays" || next === "shapes" || next === "crop" || next === "introOutro") setPlayerView("final");
  }, []);

  // Runs a segment-mutating IPC call, then records an undo/redo step
  // spanning it — captures this lesson's full segment range list right
  // before `mutate` and right after, so `applySegmentSnapshot` can restore
  // either side later. Every segment-mutating handler below routes through
  // this instead of calling `fetchSegments` itself, so each one gets
  // undo/redo "for free" without a bespoke inverse.
  const withSegmentUndo = useCallback(
    (mutate: () => Promise<void>): Promise<boolean> =>
      runExclusive(async () => {
        // Read from the database, not state: a queued edit must start from
        // the result of the one before it.
        const before = (await listLessonSegments(lessonId)).map((segment) => ({
          start: segment.start,
          end: segment.end,
        }));
        await mutate();
        const after = await listLessonSegments(lessonId);
        setSegments(after);
        const afterRanges = after.map((segment) => ({ start: segment.start, end: segment.end }));
        // An empty "before" can't be restored (a lesson needs a segment).
        if (before.length > 0) {
          pushUndo({
            undo: async () => setSegments(await applySegmentSnapshot(lessonId, before)),
            redo: async () => setSegments(await applySegmentSnapshot(lessonId, afterRanges)),
          });
        }
        return true;
      }),
    [lessonId, pushUndo, runExclusive],
  );

  /** Script tab edits: replace the lesson's segments with `ranges` as one
   * segment undo step. Resolves true once saved (false if refused, a no-op,
   * or another segment change was running). */
  const handleApplyScriptRanges = useCallback(
    async (ranges: Range[]): Promise<boolean> => {
      if (segmentOpBusyRef.current) return false;
      const unchanged =
        ranges.length === segments.length &&
        ranges.every((range, i) => range.start === segments[i].start && range.end === segments[i].end);
      if (unchanged) return false;
      if (ranges.length === 0) {
        setSegmentsError("That would remove everything in this lesson. Delete the lesson from the Lessons page instead.");
        return false;
      }
      try {
        return await withSegmentUndo(async () => {
          await applySegmentSnapshot(lessonId, ranges);
        });
      } catch (err) {
        setSegmentsError(err instanceof Error ? err.message : String(err));
        void fetchSegments();
        return false;
      }
    },
    [segments, withSegmentUndo, lessonId, fetchSegments],
  );

  // Submits the outer prompt box: always starts from this lesson's real,
  // current DB segments (no `baseline`), never anything left over from a
  // cancelled popup. Doesn't touch `segments` state either way — only opens
  // the popup on success.
  // In "final" mode the timestamps the user typed are positions in the
  // stitched lesson, so they're mapped back onto the source timeline before
  // being sent — the backend only ever speaks source time. Always maps
  // against the lesson's real current `segments` (what the Final video
  // player is actually showing), including from the popup's refine box,
  // where the *baseline* is the not-yet-applied proposal but the video the
  // user timed against is still this one.
  const resolveInstruction = useCallback(
    (instruction: string) =>
      promptTimeline === "final"
        ? rewriteFinalTimestampsToSource(instruction, segments)
        : instruction,
    [promptTimeline, segments],
  );

  const handlePreviewEdit = useCallback(async () => {
    if (aiPreviewBusy || aiInstruction.trim() === "") return;
    setAiPreviewBusy(true);
    try {
      const proposal = await previewLessonSegmentEdit(lessonId, resolveInstruction(aiInstruction));
      setProposedSegments(proposal);
      setSegmentsError(null);
    } catch (err) {
      setSegmentsError(err instanceof Error ? err.message : String(err));
    } finally {
      setAiPreviewBusy(false);
    }
  }, [aiPreviewBusy, aiInstruction, lessonId, resolveInstruction]);

  useEffect(() => {
    if (aiInstruction !== "") return;
    const interval = setInterval(() => {
      setAiPlaceholderIndex((index) => (index + 1) % AI_INSTRUCTION_PLACEHOLDERS.length);
    }, 2500);
    return () => clearInterval(interval);
  }, [aiInstruction]);

  // The popup's "Update proposal": iterates on the *current* proposal
  // (passed as `baseline`), not the lesson's real DB rows.
  const handleRefineProposal = useCallback(async () => {
    if (aiPreviewBusy || proposedSegments === null || refineInstruction.trim() === "") return;
    setAiPreviewBusy(true);
    try {
      const proposal = await previewLessonSegmentEdit(
        lessonId,
        resolveInstruction(refineInstruction),
        proposedSegments,
      );
      setProposedSegments(proposal);
      setRefineInstruction("");
      setSegmentsError(null);
    } catch (err) {
      setSegmentsError(err instanceof Error ? err.message : String(err));
    } finally {
      setAiPreviewBusy(false);
    }
  }, [aiPreviewBusy, proposedSegments, refineInstruction, lessonId, resolveInstruction]);

  const handleApplyProposal = useCallback(async () => {
    if (aiApplyBusy || proposedSegments === null || proposedSegments.length === 0) return;
    setAiApplyBusy(true);
    try {
      await withSegmentUndo(async () => {
        await applyLessonSegmentEdit(lessonId, proposedSegments);
      });
      setProposedSegments(null);
      setRefineInstruction("");
      setAiInstruction("");
      setSegmentsError(null);
    } catch (err) {
      setSegmentsError(err instanceof Error ? err.message : String(err));
    } finally {
      setAiApplyBusy(false);
    }
  }, [aiApplyBusy, proposedSegments, lessonId, withSegmentUndo]);

  // No calls, `segments` untouched — the outer instruction textarea is left
  // as-is so the user can tweak wording and resubmit (which always goes
  // through the no-`baseline` path above, so it never inherits this).
  const handleCancelProposal = useCallback(() => {
    setProposedSegments(null);
    setRefineInstruction("");
  }, []);

  const commitSummary = useCallback(async () => {
    if (!lesson || summaryBusy) return;
    if (summaryDraft === undefined) return;
    const trimmed = summaryDraft.trim();
    setSummaryDraft(undefined);
    if (trimmed === (lesson.summary ?? "")) return;
    setSummaryBusy(true);
    try {
      setLesson(await updateLesson(lesson.id, { summary: trimmed }));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSummaryBusy(false);
    }
  }, [lesson, summaryDraft, summaryBusy]);

  const commitTitle = useCallback(async () => {
    if (!lesson || titleBusy) return;
    if (titleDraft === undefined) return;
    const trimmed = titleDraft.trim();
    setTitleDraft(undefined);
    // An empty title would leave the lesson unlabeled everywhere it's
    // referenced (breadcrumbs, the grid tile, exports) — revert instead.
    if (trimmed === "" || trimmed === lesson.title) return;
    setTitleBusy(true);
    try {
      setLesson(await updateLesson(lesson.id, { title: trimmed }));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTitleBusy(false);
    }
  }, [lesson, titleDraft, titleBusy]);

  const handleExport = useCallback(async () => {
    if (exporting) return;
    setExportError(null);
    try {
      const dir = await open({ directory: true });
      if (!dir || typeof dir !== "string") return;
      setExporting(true);
      // The export reads the crop from the database: save a change still
      // waiting first.
      await flushCrop();
      await queueExport([lessonId], dir);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  }, [exporting, lessonId, flushCrop]);

  const commitSegmentStart = useCallback(
    async (segment: LessonSegment) => {
      if (segmentBusyIds.has(segment.id)) {
        setSegmentsError("Still saving the previous change — try again in a moment.");
        return;
      }
      const draft = startDrafts[segment.id];
      setStartDrafts((prev) => {
        if (!(segment.id in prev)) return prev;
        const next = { ...prev };
        delete next[segment.id];
        return next;
      });
      if (draft === undefined) return;
      const parsed = parseTimestampMs(draft);
      if (parsed === null) {
        setSegmentsError("Start must be in hh:mm:ss:fff format.");
        return;
      }
      if (!(parsed < segment.end)) {
        setSegmentsError("Start must be less than end — change ignored.");
        return;
      }
      setSegmentBusyIds((prev) => new Set(prev).add(segment.id));
      try {
        await withSegmentUndo(async () => {
          await updateLessonSegment(segment.id, parsed, segment.end);
        });
        setSegmentsError(null);
      } catch (err) {
        setSegmentsError(err instanceof Error ? err.message : String(err));
      } finally {
        setSegmentBusyIds((prev) => {
          const next = new Set(prev);
          next.delete(segment.id);
          return next;
        });
      }
    },
    [startDrafts, segmentBusyIds, withSegmentUndo],
  );

  const commitSegmentEnd = useCallback(
    async (segment: LessonSegment) => {
      if (segmentBusyIds.has(segment.id)) {
        setSegmentsError("Still saving the previous change — try again in a moment.");
        return;
      }
      const draft = endDrafts[segment.id];
      setEndDrafts((prev) => {
        if (!(segment.id in prev)) return prev;
        const next = { ...prev };
        delete next[segment.id];
        return next;
      });
      if (draft === undefined) return;
      const parsed = parseTimestampMs(draft);
      if (parsed === null) {
        setSegmentsError("End must be in hh:mm:ss:fff format.");
        return;
      }
      if (!(parsed > segment.start)) {
        setSegmentsError("End must be greater than start — change ignored.");
        return;
      }
      setSegmentBusyIds((prev) => new Set(prev).add(segment.id));
      try {
        await withSegmentUndo(async () => {
          await updateLessonSegment(segment.id, segment.start, parsed);
        });
        setSegmentsError(null);
      } catch (err) {
        setSegmentsError(err instanceof Error ? err.message : String(err));
      } finally {
        setSegmentBusyIds((prev) => {
          const next = new Set(prev);
          next.delete(segment.id);
          return next;
        });
      }
    },
    [endDrafts, segmentBusyIds, withSegmentUndo],
  );

  // Step size for the Start/End fields' ▲/▼ nudge buttons — matches the old
  // plain-seconds `<input type="number" step="0.01">` this hh:mm:ss:fff
  // field replaced, so nudging still moves in 10ms increments.
  const BOUND_STEP_SECONDS = 0.01;

  // Nudges one bound of `segment` by ±`BOUND_STEP_SECONDS`, committing
  // immediately (no draft/blur step, unlike typing into the field) — same
  // in-flight guard and error handling as `commitSegmentStart`/`commitSegmentEnd`.
  // Silently no-ops if the nudge would push start past end or below zero,
  // same "change ignored" spirit as those two without needing a banner for
  // what's obviously just the button being at its limit.
  const adjustSegmentBound = useCallback(
    async (segment: LessonSegment, bound: "start" | "end", direction: 1 | -1) => {
      if (segmentBusyIds.has(segment.id)) return;
      const delta = direction * BOUND_STEP_SECONDS;
      const nextStart = bound === "start" ? segment.start + delta : segment.start;
      const nextEnd = bound === "end" ? segment.end + delta : segment.end;
      if (nextStart < 0 || !(nextStart < nextEnd)) return;
      setSegmentBusyIds((prev) => new Set(prev).add(segment.id));
      try {
        await withSegmentUndo(async () => {
          await updateLessonSegment(segment.id, nextStart, nextEnd);
        });
        if (bound === "start") {
          setStartDrafts((prev) => {
            if (!(segment.id in prev)) return prev;
            const next = { ...prev };
            delete next[segment.id];
            return next;
          });
        } else {
          setEndDrafts((prev) => {
            if (!(segment.id in prev)) return prev;
            const next = { ...prev };
            delete next[segment.id];
            return next;
          });
        }
        setSegmentsError(null);
      } catch (err) {
        setSegmentsError(err instanceof Error ? err.message : String(err));
      } finally {
        setSegmentBusyIds((prev) => {
          const next = new Set(prev);
          next.delete(segment.id);
          return next;
        });
      }
    },
    [segmentBusyIds, withSegmentUndo],
  );

  const handleTrimSegmentStart = useCallback(
    async (segment: LessonSegment) => {
      if (segmentBusyIds.has(segment.id)) return;
      if (!(currentTime < segment.end)) {
        setSegmentsError("Trim Start must land before the segment's end — change ignored.");
        return;
      }
      setSegmentBusyIds((prev) => new Set(prev).add(segment.id));
      try {
        await withSegmentUndo(async () => {
          await updateLessonSegment(segment.id, currentTime, segment.end);
        });
        setStartDrafts((prev) => {
          if (!(segment.id in prev)) return prev;
          const next = { ...prev };
          delete next[segment.id];
          return next;
        });
        setSegmentsError(null);
      } catch (err) {
        setSegmentsError(err instanceof Error ? err.message : String(err));
      } finally {
        setSegmentBusyIds((prev) => {
          const next = new Set(prev);
          next.delete(segment.id);
          return next;
        });
      }
    },
    [currentTime, segmentBusyIds, withSegmentUndo],
  );

  const handleTrimSegmentEnd = useCallback(
    async (segment: LessonSegment) => {
      if (segmentBusyIds.has(segment.id)) return;
      if (!(currentTime > segment.start)) {
        setSegmentsError("Trim End must land after the segment's start — change ignored.");
        return;
      }
      setSegmentBusyIds((prev) => new Set(prev).add(segment.id));
      try {
        await withSegmentUndo(async () => {
          await updateLessonSegment(segment.id, segment.start, currentTime);
        });
        setEndDrafts((prev) => {
          if (!(segment.id in prev)) return prev;
          const next = { ...prev };
          delete next[segment.id];
          return next;
        });
        setSegmentsError(null);
      } catch (err) {
        setSegmentsError(err instanceof Error ? err.message : String(err));
      } finally {
        setSegmentBusyIds((prev) => {
          const next = new Set(prev);
          next.delete(segment.id);
          return next;
        });
      }
    },
    [currentTime, segmentBusyIds, withSegmentUndo],
  );

  /** Opens the shared delete-confirmation `AlertDialog` for `segment` — the
   * actual delete happens in `handleConfirmDeleteSegment` once the user
   * confirms (same split as `HomeView`'s `handleRemove`/`handleConfirmRemove`
   * pair, replacing this function's old `window.confirm`). */
  const handleDeleteSegment = useCallback(
    (segment: LessonSegment) => {
      if (segmentBusyIds.has(segment.id)) return;
      setPendingDeleteSegment(segment);
    },
    [segmentBusyIds],
  );

  const handleConfirmDeleteSegment = useCallback(async () => {
    const segment = pendingDeleteSegment;
    if (!segment) return;
    setPendingDeleteSegment(null);
    setSegmentBusyIds((prev) => new Set(prev).add(segment.id));
    try {
      // Not routed through `withSegmentUndo` — a delete that takes the
      // whole lesson down with it (see below) leaves nothing on this page
      // to restore a snapshot into, so it must never push an undo entry.
      // Still under the shared lock, after any edit already running.
      await runExclusive(async () => {
        const before = (await listLessonSegments(lessonId)).map((s) => ({ start: s.start, end: s.end }));
        const result = await deleteLessonSegment(segment.id);
        if (result.lesson_deleted) {
          // The lesson itself no longer exists — nothing left to edit here.
          onNavigateLessons();
          return;
        }
        const after = await listLessonSegments(lessonId);
        setSegments(after);
        const afterRanges = after.map((s) => ({ start: s.start, end: s.end }));
        pushUndo({
          undo: async () => setSegments(await applySegmentSnapshot(lessonId, before)),
          redo: async () => setSegments(await applySegmentSnapshot(lessonId, afterRanges)),
        });
        setSegmentsError(null);
      });
    } catch (err) {
      setSegmentsError(err instanceof Error ? err.message : String(err));
    } finally {
      setSegmentBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(segment.id);
        return next;
      });
    }
  }, [pendingDeleteSegment, lessonId, onNavigateLessons, pushUndo, runExclusive]);

  // Swaps `segments[index]` with its neighbor at `index + direction` (-1 =
  // up/earlier, +1 = down/later) — playback order only, doesn't touch any
  // segment's own start/end. Busy-guards on both ids involved, same
  // in-flight-guard convention as the other segment mutations here.
  const handleMoveSegment = useCallback(
    async (index: number, direction: -1 | 1) => {
      const other = index + direction;
      if (other < 0 || other >= segments.length) return;
      const a = segments[index];
      const b = segments[other];
      if (segmentBusyIds.has(a.id) || segmentBusyIds.has(b.id)) return;
      setSegmentBusyIds((prev) => new Set(prev).add(a.id).add(b.id));
      try {
        const reordered = [...segments];
        reordered[index] = b;
        reordered[other] = a;
        await withSegmentUndo(async () => {
          await reorderLessonSegments(
            lessonId,
            reordered.map((segment) => segment.id),
          );
        });
        setSegmentsError(null);
      } catch (err) {
        setSegmentsError(err instanceof Error ? err.message : String(err));
      } finally {
        setSegmentBusyIds((prev) => {
          const next = new Set(prev);
          next.delete(a.id);
          next.delete(b.id);
          return next;
        });
      }
    },
    [segments, segmentBusyIds, lessonId, withSegmentUndo],
  );

  const handleSplitSegment = useCallback(
    async (segment: LessonSegment) => {
      try {
        await withSegmentUndo(async () => {
          await splitLesson(lessonId, segment.id, currentTime);
        });
        setSegmentsError(null);
      } catch (err) {
        setSegmentsError(err instanceof Error ? err.message : String(err));
      }
    },
    [lessonId, currentTime, withSegmentUndo],
  );

  // Adds a new segment `[start, end)` to this lesson from the side-by-side
  // `SourceVideoPreview`'s Mark In/Out controls — this page only ever has
  // one lesson to target (unlike `LessonEditorView`'s multi-lesson
  // selection), so `hasSelectedLesson` is always true and there's no
  // selection state to thread through. Rethrows on failure so
  // `SourceVideoPreview` leaves the user's marks in place to retry, same
  // contract as `LessonEditorView`'s own `handleAddSegment`.
  const handleAddSourceSegment = useCallback(
    async (start: number, end: number) => {
      try {
        await withSegmentUndo(async () => {
          await addLessonSegment(lessonId, start, end);
        });
        setSegmentsError(null);
      } catch (err) {
        setSegmentsError(err instanceof Error ? err.message : String(err));
        throw err;
      }
    },
    [lessonId, withSegmentUndo],
  );

  // Cumulative virtual-timeline duration *before* each segment — what lets
  // the read-only "final video" columns below show each segment's position
  // in the exported lesson rather than the source file. Shares its math with
  // the prompt's Original/Final timestamp conversion via `../lib/timeline`,
  // so the numbers shown here and the ones a "final" instruction is read
  // against can't drift apart.
  const segmentOffsets = useMemo(() => computeSegmentOffsets(segments), [segments]);

  return (
    <div className="pb-32">
      <Breadcrumbs
        crumbs={[
          { label: "Projects", onClick: onNavigateHome },
          ...(project ? [{ label: project.name, onClick: onNavigateProject }] : []),
          ...(video ? [{ label: basename(video.file_path), onClick: onNavigateTranscript }] : []),
          { label: "Lessons", onClick: onNavigateLessons },
          { label: lesson?.title ?? "Lesson" },
        ]}
      />

      {loading && <p>Loading lesson…</p>}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {!loading && (!video || !lesson) && (
        <p>
          Lesson not found —{" "}
          <Button
            type="button"
            variant="link"
            className="h-auto p-0 align-baseline"
            onClick={onNavigateLessons}
          >
            back to lessons
          </Button>
          .
        </p>
      )}

      {video && lesson && (
        <>
          <div className="mt-4 flex items-start justify-between gap-4">
            {isEditingTitle ? (
              <Input
                type="text"
                autoFocus
                className="min-w-32 flex-1 px-1 py-0.5 text-2xl font-semibold shadow-none dark:bg-transparent"
                value={titleDraft ?? lesson.title}
                disabled={titleBusy}
                onChange={(event) => setTitleDraft(event.target.value)}
                onBlur={() => {
                  void commitTitle();
                  setIsEditingTitle(false);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                  if (event.key === "Escape") {
                    setTitleDraft(undefined);
                    setIsEditingTitle(false);
                  }
                }}
                aria-label="Lesson title"
              />
            ) : (
              <h1 className="min-w-32 flex-1 text-2xl font-semibold">
                {lesson.title}
                <button
                  type="button"
                  className="ml-2 inline-flex align-middle text-muted-foreground opacity-70 transition-opacity hover:text-foreground hover:opacity-100"
                  onClick={() => {
                    setTitleDraft(lesson.title);
                    setIsEditingTitle(true);
                  }}
                  aria-label="Edit lesson title"
                >
                  <Pencil className="h-4 w-4" />
                </button>
              </h1>
            )}
            <div className="flex shrink-0 items-center gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => void handleUndo()}
                disabled={undoStack.length === 0}
              >
                Undo
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => void handleRedo()}
                disabled={redoStack.length === 0}
              >
                Redo
              </Button>
              <Button type="button" disabled={exporting} onClick={() => void handleExport()}>
                {exporting ? "Queuing export…" : "Export"}
              </Button>
            </div>
          </div>
          {exportError && (
            <Alert variant="destructive" className="my-2">
              <AlertDescription>{exportError}</AlertDescription>
            </Alert>
          )}

          <div className="mt-4 w-full max-w-[80%]">
            {isEditingSummary ? (
              <Textarea
                autoFocus
                className="w-full"
                value={summaryDraft ?? lesson.summary ?? ""}
                disabled={summaryBusy}
                onChange={(event) => setSummaryDraft(event.target.value)}
                onBlur={() => {
                  void commitSummary();
                  setIsEditingSummary(false);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setSummaryDraft(undefined);
                    setIsEditingSummary(false);
                  }
                }}
                placeholder="Summary…"
                rows={3}
                aria-label={`Summary for lesson ${lesson.title}`}
              />
            ) : (
              <p className="w-full whitespace-pre-wrap text-base text-foreground/90">
                {lesson.summary || "No summary yet."}
                <button
                  type="button"
                  className="ml-2 inline-flex align-middle text-muted-foreground opacity-70 transition-opacity hover:text-foreground hover:opacity-100"
                  onClick={() => {
                    setSummaryDraft(lesson.summary ?? "");
                    setIsEditingSummary(true);
                  }}
                  aria-label="Edit summary"
                >
                  <Pencil className="h-4 w-4" />
                </button>
              </p>
            )}
          </div>

          {lessonLength > 0 && (
            <p className="mt-3 mb-0 text-sm tabular-nums" title="Lesson length before → after removed words and pauses">
              Length {formatLength(lessonLength)} → {formatLength(lessonLengthAfter)}
              {lessonLength - lessonLengthAfter >= 0.5 && (
                <span className="ml-1.5 text-red-400">(−{formatLength(lessonLength - lessonLengthAfter)})</span>
              )}
            </p>
          )}

          {/* Tabs on the left, one sticky video on the right
             (docs/text-editing-plan.md §6.3). Tab panels stay mounted and
             are only hidden, so drafts in one survive switching to another. */}
          <div
            ref={editorGridRef}
            className="mt-4 grid grid-cols-[minmax(0,1fr)_12px_var(--preview-w,42%)] items-start gap-3 max-[1000px]:grid-cols-1"
            style={previewWidth ? ({ "--preview-w": `${previewWidth}px` } as React.CSSProperties) : undefined}
          >
            <div className="min-w-0 max-[1000px]:order-2">
              <div
                role="tablist"
                aria-label="Lesson editor"
                className="sticky top-0 z-30 flex flex-wrap gap-1 border-b border-border bg-background pt-2"
              >
                {EDITOR_TABS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={tab === item.id}
                    onClick={() => selectTab(item.id)}
                    className={cn(
                      "-mb-px cursor-pointer border-b-2 px-3 py-2 text-sm",
                      tab === item.id
                        ? "border-foreground font-medium text-foreground"
                        : "border-transparent text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <div role="tabpanel" hidden={tab !== "script"}>
                <LessonScript
                  ref={scriptRef}
                  active={tab === "script"}
                  lessonSegments={segments}
                  transcriptSegments={transcriptSegments}
                  words={words}
                  pauses={pauses}
                  pausesByWordId={pausesByWordId}
                  busy={segmentOpBusy || fetchingWords}
                  fetchingWords={fetchingWords}
                  fetchDetail={videoProgressMap[videoId]?.detail ?? null}
                  onFetchWords={() => void handleFetchWords()}
                  onApplyRanges={handleApplyScriptRanges}
                  onEditText={handleEditWords}
                  hasTimedLayers={overlays.length > 0 || regionEditor.previewRegions.length > 0}
                  onUndo={() => void handleUndo()}
                  undoDepth={undoStack.length}
                  onSeek={handleScriptSeek}
                />
              </div>

              <div role="tabpanel" hidden={tab !== "segments"}>
              <ul className="m-0 mt-2 flex list-none flex-col gap-2 p-0">
                {segments.map((segment, index) => {
                  const isSegmentBusy = segmentBusyIds.has(segment.id);
                  const canSplitSegment = currentTime > segment.start && currentTime < segment.end;
                  // Same "is the playhead inside this segment's range" check as
                  // `canSplitSegment` above, just against the final-video-only
                  // `finalVideoTime` instead of the shared `currentTime`.
                  const isActiveSegment = finalVideoTime > segment.start && finalVideoTime < segment.end;
                  return (
                    <li
                      key={segment.id}
                      className={cn(
                        "flex flex-wrap items-center gap-3 border-b border-border py-1.5 px-2 text-sm last:border-b-0",
                        isActiveSegment && "rounded-md bg-muted/60 ring-1 ring-inset ring-ring",
                      )}
                    >
                      <div className="flex flex-col items-center gap-0.5">
                        <span className="text-xs text-muted-foreground">{index + 1}</span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={isSegmentBusy || index === 0}
                          onClick={() => void handleMoveSegment(index, -1)}
                          aria-label="Move segment earlier"
                        >
                          <ChevronUp />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={isSegmentBusy || index === segments.length - 1}
                          onClick={() => void handleMoveSegment(index, 1)}
                          aria-label="Move segment later"
                        >
                          <ChevronDown />
                        </Button>
                      </div>
                      <label className="flex flex-col gap-0.5 text-xs">
                        Start
                        <div className="relative">
                          <Input
                            type="text"
                            inputMode="numeric"
                            pattern="\d+:[0-5]?\d:[0-5]?\d:\d{3}"
                            placeholder="hh:mm:ss:fff"
                            disabled={isSegmentBusy}
                            value={startDrafts[segment.id] ?? formatTimestampMs(segment.start)}
                            onChange={(event) =>
                              setStartDrafts((prev) => ({ ...prev, [segment.id]: event.target.value }))
                            }
                            onBlur={() => void commitSegmentStart(segment)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") event.currentTarget.blur();
                            }}
                            aria-label={`Start time for segment ${segment.id}`}
                            className="h-7 w-32 pr-5 font-mono text-xs tabular-nums"
                          />
                          <div className="absolute inset-y-0 right-0.5 flex flex-col justify-center">
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              disabled={isSegmentBusy}
                              onClick={() => void adjustSegmentBound(segment, "start", 1)}
                              aria-label={`Increase start time for segment ${segment.id}`}
                              className="h-3 w-4 [&_svg]:size-2.5"
                            >
                              <ChevronUp />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              disabled={isSegmentBusy}
                              onClick={() => void adjustSegmentBound(segment, "start", -1)}
                              aria-label={`Decrease start time for segment ${segment.id}`}
                              className="h-3 w-4 [&_svg]:size-2.5"
                            >
                              <ChevronDown />
                            </Button>
                          </div>
                        </div>
                      </label>
                      <label className="flex flex-col gap-0.5 text-xs">
                        End
                        <div className="relative">
                          <Input
                            type="text"
                            inputMode="numeric"
                            pattern="\d+:[0-5]?\d:[0-5]?\d:\d{3}"
                            placeholder="hh:mm:ss:fff"
                            disabled={isSegmentBusy}
                            value={endDrafts[segment.id] ?? formatTimestampMs(segment.end)}
                            onChange={(event) =>
                              setEndDrafts((prev) => ({ ...prev, [segment.id]: event.target.value }))
                            }
                            onBlur={() => void commitSegmentEnd(segment)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") event.currentTarget.blur();
                            }}
                            aria-label={`End time for segment ${segment.id}`}
                            className="h-7 w-32 pr-5 font-mono text-xs tabular-nums"
                          />
                          <div className="absolute inset-y-0 right-0.5 flex flex-col justify-center">
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              disabled={isSegmentBusy}
                              onClick={() => void adjustSegmentBound(segment, "end", 1)}
                              aria-label={`Increase end time for segment ${segment.id}`}
                              className="h-3 w-4 [&_svg]:size-2.5"
                            >
                              <ChevronUp />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              disabled={isSegmentBusy}
                              onClick={() => void adjustSegmentBound(segment, "end", -1)}
                              aria-label={`Decrease end time for segment ${segment.id}`}
                              className="h-3 w-4 [&_svg]:size-2.5"
                            >
                              <ChevronDown />
                            </Button>
                          </div>
                        </div>
                      </label>
                      <span className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                        Final video start
                        <span className="tabular-nums" aria-label={`Final video start time for segment ${segment.id}`}>
                          {formatTimestampMs(segmentOffsets[index])}
                        </span>
                      </span>
                      <span className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                        Final video end
                        <span className="tabular-nums" aria-label={`Final video end time for segment ${segment.id}`}>
                          {formatTimestampMs(segmentOffsets[index] + (segment.end - segment.start))}
                        </span>
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={isSegmentBusy}
                          onClick={() => void handleTrimSegmentStart(segment)}
                        >
                          Trim Start
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={isSegmentBusy}
                          onClick={() => void handleTrimSegmentEnd(segment)}
                        >
                          Trim End
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={!canSplitSegment || isSegmentBusy}
                          onClick={() => void handleSplitSegment(segment)}
                        >
                          Split at playhead
                        </Button>
                      </div>
                      <Button
                        type="button"
                        variant="destructive"
                        size="icon-sm"
                        className="ml-auto"
                        disabled={isSegmentBusy}
                        aria-label={`Delete segment ${segment.id}`}
                        title="Delete segment"
                        onClick={() => handleDeleteSegment(segment)}
                      >
                        <Trash2 />
                      </Button>
                    </li>
                  );
                })}
              </ul>
              </div>

              <div role="tabpanel" hidden={tab !== "overlays"}>
              {/* Still-image overlays composited over this lesson's own final
                 video, live in preview and at export time (`0007_frame_overlays.sql`,
                 lesson-scoped since `0009_frame_overlay_lesson_scoped.sql`) —
                 never spliced into the timeline, so video duration/transcript
                 segments/audio are untouched. `start`/`end` are virtual,
                 stitched-lesson seconds (0 = the start of this lesson's own
                 output), matching the Final video player's own scrubber — not
                 shareable across other lessons of the same video. Each overlay
                 has its own scale_percent (100 = fills the frame, lower shrinks
                 toward the center). */}
              <div className="pt-2">
                <p className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                  Overlays
                </p>

                <div className="flex flex-wrap items-end gap-3">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={overlayFormBusy}
                    onClick={() => void handlePickOverlayImage("image")}
                  >
                    Insert image{pendingOverlays.length > 0 ? "s" : ""}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={overlayFormBusy}
                    title="Plays silently over the lesson; the lesson's own audio keeps playing"
                    onClick={() => void handlePickOverlayImage("video")}
                  >
                    Insert video
                  </Button>
                </div>

                {pendingOverlays.length > 0 && (
                  <div className="mt-3 flex flex-col gap-2 rounded-md border border-border p-2">
                    {pendingOverlays.map((draft) => (
                      <div key={draft.id} className="flex flex-wrap items-end gap-3">
                        <span className="min-w-0 flex-1 truncate text-xs">
                          <OverlayKindTag path={draft.imagePath} />
                          {basename(draft.imagePath)}
                        </span>
                        <label className="flex flex-col gap-0.5 text-xs">
                          Start
                          <div className="relative">
                            <Input
                              type="text"
                              inputMode="numeric"
                              pattern="\d+:[0-5]?\d:[0-5]?\d:\d{3}"
                              placeholder="hh:mm:ss:fff"
                              disabled={overlayFormBusy}
                              value={draft.startDraft}
                              onChange={(event) =>
                                handlePendingOverlayFieldChange(draft.id, "startDraft", event.target.value)
                              }
                              aria-label={`Start time for ${basename(draft.imagePath)}`}
                              className="h-7 w-32 pr-5 font-mono text-xs tabular-nums"
                            />
                            <div className="absolute inset-y-0 right-0.5 flex flex-col justify-center">
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                disabled={overlayFormBusy}
                                onClick={() => handleNudgePendingOverlayStart(draft.id, 1)}
                                aria-label={`Increase start time for ${basename(draft.imagePath)}`}
                                className="h-3 w-4 [&_svg]:size-2.5"
                              >
                                <ChevronUp />
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                disabled={overlayFormBusy}
                                onClick={() => handleNudgePendingOverlayStart(draft.id, -1)}
                                aria-label={`Decrease start time for ${basename(draft.imagePath)}`}
                                className="h-3 w-4 [&_svg]:size-2.5"
                              >
                                <ChevronDown />
                              </Button>
                            </div>
                          </div>
                        </label>
                        <label className="flex flex-col gap-0.5 text-xs">
                          Duration (s)
                          <Input
                            type="number"
                            min="0.1"
                            step="0.1"
                            disabled={overlayFormBusy}
                            value={draft.durationDraft}
                            onChange={(event) =>
                              handlePendingOverlayFieldChange(draft.id, "durationDraft", event.target.value)
                            }
                            aria-label={`Duration in seconds for ${basename(draft.imagePath)}`}
                            className="h-7 w-20 text-xs tabular-nums"
                          />
                        </label>
                        <label className="flex flex-col gap-0.5 text-xs">
                          Scale (%)
                          <Input
                            type="number"
                            min="1"
                            max="100"
                            step="1"
                            disabled={overlayFormBusy}
                            value={draft.scalePercentDraft}
                            onChange={(event) =>
                              handlePendingOverlayFieldChange(draft.id, "scalePercentDraft", event.target.value)
                            }
                            aria-label={`Scale percent for ${basename(draft.imagePath)}`}
                            title="100% fills the frame; lower values shrink the image toward the center"
                            className="h-7 w-16 text-xs tabular-nums"
                          />
                        </label>
                        <label className="flex flex-col gap-0.5 text-xs">
                          X (%)
                          <Input
                            type="number"
                            min="0"
                            max="100"
                            step="1"
                            disabled={overlayFormBusy}
                            value={draft.xPercentDraft}
                            onChange={(event) =>
                              handlePendingOverlayFieldChange(draft.id, "xPercentDraft", event.target.value)
                            }
                            aria-label={`Horizontal position for ${basename(draft.imagePath)}`}
                            title="0 = left edge, 50 = centered, 100 = right edge"
                            className="h-7 w-16 text-xs tabular-nums"
                          />
                        </label>
                        <label className="flex flex-col gap-0.5 text-xs">
                          Y (%)
                          <Input
                            type="number"
                            min="0"
                            max="100"
                            step="1"
                            disabled={overlayFormBusy}
                            value={draft.yPercentDraft}
                            onChange={(event) =>
                              handlePendingOverlayFieldChange(draft.id, "yPercentDraft", event.target.value)
                            }
                            aria-label={`Vertical position for ${basename(draft.imagePath)}`}
                            title="0 = top edge, 50 = centered, 100 = bottom edge"
                            className="h-7 w-16 text-xs tabular-nums"
                          />
                        </label>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          disabled={overlayFormBusy}
                          aria-label={`Remove ${basename(draft.imagePath)} from batch`}
                          title="Remove from batch"
                          onClick={() => handleRemovePendingOverlay(draft.id)}
                        >
                          <Trash2 />
                        </Button>
                        {draft.error && <p className="w-full text-xs text-destructive">{draft.error}</p>}
                      </div>
                    ))}

                    <div className="flex gap-2">
                      <Button
                        type="button"
                        size="sm"
                        disabled={overlayFormBusy}
                        onClick={() => void handleAddPendingOverlays()}
                      >
                        {overlayFormBusy
                          ? "Adding…"
                          : `Add ${pendingOverlays.length} overlay${pendingOverlays.length === 1 ? "" : "s"}`}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={overlayFormBusy}
                        onClick={handleCancelOverlayForm}
                      >
                        Cancel all
                      </Button>
                    </div>
                  </div>
                )}

                {overlaysError && <p className="mt-2 text-sm text-destructive">{overlaysError}</p>}
                {overlaysLoading && <p className="mt-2 text-sm text-muted-foreground">Loading overlays…</p>}

                <ul className="m-0 mt-3 flex list-none flex-col gap-1 p-0">
                  {overlays.map((overlay) =>
                    editingOverlay?.id === overlay.id ? (
                      <li key={overlay.id} className="border-b border-border py-1.5 px-2 last:border-b-0">
                        <div className="flex flex-wrap items-end gap-3">
                          <span className="min-w-0 flex-1 truncate text-xs">
                            <OverlayKindTag path={overlay.image_path} />
                            {basename(overlay.image_path)}
                          </span>
                          <label className="flex flex-col gap-0.5 text-xs">
                            Start
                            <div className="relative">
                              <Input
                                type="text"
                                inputMode="numeric"
                                pattern="\d+:[0-5]?\d:[0-5]?\d:\d{3}"
                                placeholder="hh:mm:ss:fff"
                                disabled={overlayFormBusy}
                                value={editingOverlay.startDraft}
                                onChange={(event) => handleEditOverlayFieldChange("startDraft", event.target.value)}
                                aria-label={`Start time for ${basename(overlay.image_path)}`}
                                className="h-7 w-32 pr-5 font-mono text-xs tabular-nums"
                              />
                              <div className="absolute inset-y-0 right-0.5 flex flex-col justify-center">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  disabled={overlayFormBusy}
                                  onClick={() => handleNudgeEditOverlayStart(1)}
                                  aria-label={`Increase start time for ${basename(overlay.image_path)}`}
                                  className="h-3 w-4 [&_svg]:size-2.5"
                                >
                                  <ChevronUp />
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  disabled={overlayFormBusy}
                                  onClick={() => handleNudgeEditOverlayStart(-1)}
                                  aria-label={`Decrease start time for ${basename(overlay.image_path)}`}
                                  className="h-3 w-4 [&_svg]:size-2.5"
                                >
                                  <ChevronDown />
                                </Button>
                              </div>
                            </div>
                          </label>
                          <label className="flex flex-col gap-0.5 text-xs">
                            Duration (s)
                            <Input
                              type="number"
                              min="0.1"
                              step="0.1"
                              disabled={overlayFormBusy}
                              value={editingOverlay.durationDraft}
                              onChange={(event) => handleEditOverlayFieldChange("durationDraft", event.target.value)}
                              aria-label={`Duration in seconds for ${basename(overlay.image_path)}`}
                              className="h-7 w-20 text-xs tabular-nums"
                            />
                          </label>
                          <label className="flex flex-col gap-0.5 text-xs">
                            Scale (%)
                            <Input
                              type="number"
                              min="1"
                              max="100"
                              step="1"
                              disabled={overlayFormBusy}
                              value={editingOverlay.scalePercentDraft}
                              onChange={(event) =>
                                handleEditOverlayFieldChange("scalePercentDraft", event.target.value)
                              }
                              aria-label={`Scale percent for ${basename(overlay.image_path)}`}
                              title="100% fills the frame; lower values shrink the image toward the center"
                              className="h-7 w-16 text-xs tabular-nums"
                            />
                          </label>
                          <label className="flex flex-col gap-0.5 text-xs">
                            X (%)
                            <Input
                              type="number"
                              min="0"
                              max="100"
                              step="1"
                              disabled={overlayFormBusy}
                              value={editingOverlay.xPercentDraft}
                              onChange={(event) => handleEditOverlayFieldChange("xPercentDraft", event.target.value)}
                              aria-label={`Horizontal position for ${basename(overlay.image_path)}`}
                              title="0 = left edge, 50 = centered, 100 = right edge"
                              className="h-7 w-16 text-xs tabular-nums"
                            />
                          </label>
                          <label className="flex flex-col gap-0.5 text-xs">
                            Y (%)
                            <Input
                              type="number"
                              min="0"
                              max="100"
                              step="1"
                              disabled={overlayFormBusy}
                              value={editingOverlay.yPercentDraft}
                              onChange={(event) => handleEditOverlayFieldChange("yPercentDraft", event.target.value)}
                              aria-label={`Vertical position for ${basename(overlay.image_path)}`}
                              title="0 = top edge, 50 = centered, 100 = bottom edge"
                              className="h-7 w-16 text-xs tabular-nums"
                            />
                          </label>
                          <Button
                            type="button"
                            size="sm"
                            disabled={overlayFormBusy}
                            onClick={() => void handleSaveEditOverlay()}
                          >
                            {overlayFormBusy ? "Saving…" : "Save"}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={overlayFormBusy}
                            onClick={handleCancelEditOverlay}
                          >
                            Cancel
                          </Button>
                          {editingOverlay.error && (
                            <p className="w-full text-xs text-destructive">{editingOverlay.error}</p>
                          )}
                        </div>
                      </li>
                    ) : (
                      <li
                        key={overlay.id}
                        className="flex items-center justify-between gap-2 border-b border-border py-1.5 px-2 text-sm last:border-b-0"
                      >
                        <span className="truncate">
                          <OverlayKindTag path={overlay.image_path} />
                          {basename(overlay.image_path)}
                        </span>
                        <span className="tabular-nums text-muted-foreground">
                          {formatTimestamp(overlay.start)}–{formatTimestamp(overlay.end)} · {overlay.scale_percent}% ·{" "}
                          {overlay.x_percent}/{overlay.y_percent}
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Edit overlay ${basename(overlay.image_path)}`}
                          title="Edit overlay"
                          onClick={() => handleStartEditOverlay(overlay)}
                        >
                          <Pencil />
                        </Button>
                        <Button
                          type="button"
                          variant="destructive"
                          size="icon-sm"
                          aria-label={`Delete overlay ${basename(overlay.image_path)}`}
                          title="Delete overlay"
                          onClick={() => void handleDeleteOverlay(overlay.id)}
                        >
                          <Trash2 />
                        </Button>
                      </li>
                    ),
                  )}
                  {overlays.length === 0 && !overlaysLoading && (
                    <li className="text-sm text-muted-foreground">No overlays yet.</li>
                  )}
                </ul>

              </div>
              </div>

              <div role="tabpanel" hidden={tab !== "shapes"} className="pt-2">
                <RegionsPanel editor={regionEditor} />
              </div>

              <div role="tabpanel" hidden={tab !== "crop"} className="pt-2">
                <CropPanel editor={cropEditor} playhead={finalVirtualTime} lessonLength={lessonLengthAfter} />
              </div>

              <div role="tabpanel" hidden={tab !== "introOutro"} className="pt-2">
                <IntroOutroBlock lessonId={lessonId} slidesState={slidesState} videoSize={videoSize} />
              </div>

              <div role="tabpanel" hidden={tab !== "voice"}>
                <VoicePanel
                  lessonId={lessonId}
                  lines={voiceLines}
                  lessonLength={lessonLengthAfter}
                  hasWords={words.length > 0}
                  voice={lessonVoice}
                  onVoice={setLessonVoice}
                  listening={listenToVoice}
                  onListeningChange={setListenToVoice}
                  onSeek={handleScriptSeek}
                  onEditLines={handleEditLines}
                />
              </div>
            </div>

            {/* Drag to resize the video column; double-click resets it. */}
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize video"
              tabIndex={0}
              title="Drag to resize the video. Double-click to reset."
              className="group sticky top-0 flex h-[70vh] cursor-col-resize touch-none items-center justify-center self-start max-[1000px]:hidden"
              onPointerDown={handleDividerPointerDown}
              onDoubleClick={() => savePreviewWidth(null)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                event.preventDefault();
                event.stopPropagation();
                const current = previewWidth ?? asideRef.current?.getBoundingClientRect().width ?? 480;
                savePreviewWidth(clampPreviewWidth(current + (event.key === "ArrowLeft" ? 40 : -40)));
              }}
            >
              <span className="h-full w-px bg-border transition-colors group-hover:w-0.5 group-hover:bg-foreground/50 group-focus-visible:w-0.5 group-focus-visible:bg-foreground/50" />
            </div>

            {/* Fills its column at the video's own aspect ratio
               (`.lesson-editor-player` in styles.css). Solid background and
               no backdrop-filter, so the players' fixed-position fullscreen
               overlays aren't trapped (see the note on the old preview
               row). */}
            <aside
              ref={asideRef}
              className="lesson-editor-player sticky top-0 z-30 min-w-0 self-start bg-background pt-2 max-[1000px]:static max-[1000px]:order-1"
            >
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex rounded-md border border-border p-0.5 text-sm" role="group" aria-label="Which video">
                  {(["final", "original"] as const).map((view) => (
                    <button
                      key={view}
                      type="button"
                      aria-pressed={playerView === view}
                      onClick={() => showPlayer(view)}
                      className={cn(
                        "cursor-pointer rounded px-2.5 py-1",
                        playerView === view ? "bg-muted font-medium" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {view === "final" ? "Final video" : "Original recording"}
                    </button>
                  ))}
                </div>
              </div>
              <div className="lesson-card-preview" hidden={playerView !== "final"}>
                  <LessonPreviewPlayer
                    ref={lessonPlayerRef}
                    onFrameTime={handleFrameTime}
                    videoFilePath={video.file_path}
                    segments={segments}
                    lessonTitle={lesson.title}
                    overlays={previewOverlays}
                    regions={regionEditor.previewRegions}
                    drawRect={regionEditor.draft ? { onDraw: regionEditor.setDraftRect } : undefined}
                    outlineRect={regionEditor.draft?.rect ?? null}
                    crop={cropEditor.loaded ? cropEditor.crop : null}
                    cropEdit={
                      tab === "crop" && cropEditor.crop.enabled
                        ? { rect: cropEditor.rect, onChange: cropEditor.setRect }
                        : null
                    }
                    slides={slidesState.slides}
                    voiceTrackPath={listenToVoice ? (lessonVoice?.track.path ?? null) : null}
                    onVideoSize={setVideoSize}
                    onTimeUpdate={(time) => {
                      setCurrentTime(time);
                      setFinalVideoTime(time);
                    }}
                    onVirtualTimeUpdate={setFinalVirtualTime}
                  />
                  {segmentsLoading && <p>Loading segments…</p>}
                  {segmentsError && <p className="error">{segmentsError}</p>}
              </div>
              {/* Mounted only while shown: its Space/arrow shortcuts are
                 document-wide and would drive a hidden player. */}
              {playerView === "original" && (
                <div className="lesson-segments-source-preview">
                  <SourceVideoPreview
                    filePath={video.file_path}
                    selectedLessonSegments={segments}
                    hasSelectedLesson
                    onTimeUpdate={setCurrentTime}
                    onAddSegment={handleAddSourceSegment}
                    controlsLayout="stacked"
                    regions={sourcePreviewRegions}
                  />
                </div>
              )}
            </aside>
          </div>

          {proposedSegments !== null && (
            <LessonAiEditReviewModal
              currentSegments={segments}
              proposedSegments={proposedSegments}
              refineInstruction={refineInstruction}
              onRefineInstructionChange={setRefineInstruction}
              onRefine={() => void handleRefineProposal()}
              onApply={() => void handleApplyProposal()}
              onCancel={handleCancelProposal}
              previewBusy={aiPreviewBusy}
              applyBusy={aiApplyBusy}
            />
          )}

          <AlertDialog
            open={pendingDeleteSegment !== null}
            onOpenChange={(open) => {
              if (!open) setPendingDeleteSegment(null);
            }}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete this segment?</AlertDialogTitle>
                <AlertDialogDescription>This cannot be undone.</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction variant="destructive" onClick={() => void handleConfirmDeleteSegment()}>
                  Delete
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          {/* `z-20`, below the sticky preview band's `z-30` — see the comment
             there. The two never overlap on screen (band pins to the top,
             this floats at the bottom), so the only thing this ordering
             decides is that a fullscreened player covers the prompt box. */}
          <div className="fixed inset-x-0 bottom-6 z-20 flex justify-center px-4">
            <div className="relative w-full max-w-xl rounded-3xl border border-border bg-background/95 shadow-lg backdrop-blur supports-[backdrop-filter]:bg-background/80">
              <Textarea
                value={aiInstruction}
                disabled={aiPreviewBusy}
                onChange={(event) => setAiInstruction(event.target.value)}
                placeholder={AI_INSTRUCTION_PLACEHOLDERS[aiPlaceholderIndex]}
                className="min-h-9 resize-none rounded-none border-none bg-transparent py-3 pl-4 pr-64 shadow-none focus-visible:border-none focus-visible:ring-0 dark:bg-transparent dark:disabled:bg-transparent"
                rows={1}
                aria-label="Describe a change to this lesson's segments"
              />
              {/* Toggle and CTA share one absolutely-positioned row pinned to
                 the bar's bottom-right, so they stay put (and stay aligned to
                 each other) as the textarea grows with a longer instruction.
                 The group's `h-7` matches the CTA's own `size="sm"` height. */}
              <div className="absolute bottom-2 right-2 flex items-center gap-2">
                <div
                  role="group"
                  aria-label="Timeline the timestamps you type refer to"
                  className="flex h-7 items-center gap-0.5 rounded-full border border-border p-0.5"
                >
                  {(
                    [
                      ["original", "Original", "Timestamps refer to the original source video"],
                      ["final", "Final", "Timestamps refer to the final, stitched lesson video"],
                    ] as const
                  ).map(([value, label, hint]) => {
                    const isActive = promptTimeline === value;
                    // With no segments there is no final timeline to time
                    // anything against, so that half of the toggle is inert.
                    const isDisabled = value === "final" && segments.length === 0;
                    return (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={isActive}
                        disabled={isDisabled}
                        title={isDisabled ? "This lesson has no segments yet" : hint}
                        onClick={() => setPromptTimeline(value)}
                        className={cn(
                          "h-6 rounded-full px-2.5 text-xs transition-colors disabled:pointer-events-none disabled:opacity-50",
                          isActive
                            ? "bg-secondary text-secondary-foreground"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
                <Button
                  type="button"
                  size="sm"
                  className="shrink-0 rounded-full"
                  disabled={aiPreviewBusy || aiInstruction.trim() === ""}
                  onClick={() => void handlePreviewEdit()}
                >
                  {aiPreviewBusy && proposedSegments === null ? "Previewing…" : "Preview Changes"}
                </Button>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

interface LessonAiEditReviewModalProps {
  currentSegments: LessonSegmentRange[];
  proposedSegments: LessonSegmentRange[];
  refineInstruction: string;
  onRefineInstructionChange: (value: string) => void;
  onRefine: () => void;
  onApply: () => void;
  onCancel: () => void;
  previewBusy: boolean;
  applyBusy: boolean;
}

/** Row-level tint for each diff row (background + left-border accent),
 * keyed the same as `getSegmentDiffBadgeClassName` — the badge alone used to
 * be the only colored element under the old CSS's `.lesson-segments-ai-diff-
 * <kind>` rules, but those rules tinted the *whole row*, so this reuses the
 * same color intent at row scope instead of shrinking it down to the badge. */
const SEGMENT_DIFF_ROW_CLASS_NAMES: Record<"unchanged" | "trimmed" | "new" | "removed", string> = {
  unchanged: "opacity-70",
  trimmed: "border-l-2 border-amber-400/70 bg-amber-400/10",
  new: "border-l-2 border-emerald-400/70 bg-emerald-400/10",
  removed: "border-l-2 border-red-400/70 bg-red-400/10 text-muted-foreground line-through",
};

/** Old-vs-new review popup for the AI segment edit prompt
 * (`docs/lesson-ai-edit-plan.md`) — opened by `LessonSegmentsView` whenever
 * `proposedSegments` is non-null. Always diffs against `currentSegments`
 * (the lesson's real, current rows), never against whatever the proposal
 * looked like before the last refine, so the review always reads as "real
 * lesson today" vs. "what would land if Apply is clicked now." */
function LessonAiEditReviewModal({
  currentSegments,
  proposedSegments,
  refineInstruction,
  onRefineInstructionChange,
  onRefine,
  onApply,
  onCancel,
  previewBusy,
  applyBusy,
}: LessonAiEditReviewModalProps) {
  const { proposedRows, removed } = useMemo(
    () => diffProposedSegments(currentSegments, proposedSegments),
    [currentSegments, proposedSegments],
  );
  const isEmptyProposal = proposedSegments.length === 0;
  const busy = previewBusy || applyBusy;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      {/* Capped at 80% of the viewport: the two segment lists, the refine
         box, its note and button, and the footer together overflow a short
         window, and `DialogContent` has no height limit of its own — the
         dialog would run off the top and bottom of the screen, taking Apply
         and Cancel with it. `flex` (over the base `grid`) plus `min-h-0` on
         the body is what lets the header and footer stay put while only the
         middle scrolls. */}
      <DialogContent
        className="flex max-h-[80vh] flex-col sm:max-w-xl"
        aria-label="Review proposed segment changes"
      >
        <DialogHeader>
          <DialogTitle>Review proposed changes</DialogTitle>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
          {isEmptyProposal ? (
            <p className="text-sm text-muted-foreground">This would remove every segment in this lesson.</p>
          ) : (
            <>
              <p className="text-sm font-semibold">Current segments</p>
              <ul className="m-0 flex max-h-[30vh] list-none flex-col gap-1 overflow-y-auto p-0">
                {currentSegments.map((segment, index) => (
                  <li
                    key={`current-${index}`}
                    className="flex items-center justify-between gap-2 rounded-md px-2 py-1 text-sm tabular-nums"
                  >
                    {formatTimestamp(segment.start)}–{formatTimestamp(segment.end)}
                  </li>
                ))}
                {currentSegments.length === 0 && <li className="text-sm text-muted-foreground">(no segments)</li>}
              </ul>

              <p className="text-sm font-semibold">Proposed segments</p>
              <ul className="m-0 flex max-h-[30vh] list-none flex-col gap-1 overflow-y-auto p-0">
                {proposedRows.map((row, index) => (
                  <li
                    key={`proposed-${index}`}
                    className={cn(
                      "flex items-center justify-between gap-2 rounded-md px-2 py-1 text-sm tabular-nums",
                      SEGMENT_DIFF_ROW_CLASS_NAMES[row.kind],
                    )}
                  >
                    {formatTimestamp(row.start)}–{formatTimestamp(row.end)}
                    <Badge variant="outline" className={getSegmentDiffBadgeClassName(row.kind)}>
                      {row.kind}
                    </Badge>
                  </li>
                ))}
                {removed.map((segment, index) => (
                  <li
                    key={`removed-${index}`}
                    className={cn(
                      "flex items-center justify-between gap-2 rounded-md px-2 py-1 text-sm tabular-nums",
                      SEGMENT_DIFF_ROW_CLASS_NAMES.removed,
                    )}
                  >
                    {formatTimestamp(segment.start)}–{formatTimestamp(segment.end)}
                    <Badge variant="outline" className={getSegmentDiffBadgeClassName("removed")}>
                      removed
                    </Badge>
                  </li>
                ))}
              </ul>
            </>
          )}

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="lesson-segments-ai-refine">Refine this proposal</Label>
            <Textarea
              id="lesson-segments-ai-refine"
              value={refineInstruction}
              disabled={busy}
              onChange={(event) => onRefineInstructionChange(event.target.value)}
              placeholder="e.g. &quot;keep more of the ending&quot;"
              rows={2}
              aria-label="Refine the proposed segment changes"
            />
          </div>
          <p className="text-sm text-muted-foreground">
            Exact timestamps (<code>m:ss</code>, <code>h:mm:ss</code>) in your instruction are
            honored precisely.
          </p>
          <Button
            type="button"
            variant="outline"
            disabled={busy || refineInstruction.trim() === ""}
            onClick={onRefine}
          >
            {previewBusy ? "Updating…" : "Update proposal"}
          </Button>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel} disabled={applyBusy}>
            Cancel
          </Button>
          <Button type="button" onClick={onApply} disabled={busy || isEmptyProposal}>
            {applyBusy ? "Applying…" : "Apply"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
