import { invoke } from "@tauri-apps/api/core";

// Design note: coursecut queries SQLite from Rust only (see
// `src-tauri/src/db.rs`), invoked here over IPC via `invoke()`. The
// frontend has no direct SQL surface — there's no `@tauri-apps/plugin-sql`
// dependency, and no `sql:*` permissions in
// `src-tauri/capabilities/default.json`.

export interface Project {
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
}

export interface Video {
  id: string;
  project_id: string;
  file_path: string;
  duration: number | null;
  transcript_status: string;
  created_at: string;
  updated_at: string;
  // Path to the cached extracted audio, set once extraction succeeds (see
  // `src-tauri/src/ffmpeg.rs`). Lets a retry tell whether extraction has
  // already completed and skip straight to transcription.
  audio_path: string | null;
  // Whether the current transcript_segments came from Whisper ("whisper",
  // the schema default) or a wholesale VTT import ("vtt", set by
  // `import_vtt_transcript`). Used by `TranscriptStageView` to hide the
  // Whisper-chunk re-transcribe sidebar for an imported transcript.
  transcript_source: string;
}

// Keep in sync with `SUPPORTED_EXTENSIONS` in `src-tauri/src/db.rs` —
// Rust is the enforcing side; this copy only feeds file-dialog filters.
export const SUPPORTED_VIDEO_EXTENSIONS = ["mp4", "mov", "mkv", "avi", "m4v"];

// Progress events (PRD-adjacent, `docs/ux-overhaul-plan.md` Phase 2) —
// emitted from Rust on the "video-progress" channel by `progress.rs` during
// the extract/transcribe/analyze pipeline. Local IPC only, consumed by
// `src/hooks/useVideoProgress.ts`. Keep in sync with `progress::Stage`/
// `progress::VideoProgress` in `src-tauri/src/progress.rs`.
export type Stage = "ExtractingAudio" | "Transcribing" | "Analyzing";

export interface VideoProgress {
  video_id: string;
  stage: Stage;
  // `null` means indeterminate (show a spinner, not a bar).
  fraction: number | null;
  detail: string | null;
  attempt: number;
}

export async function createProject(name: string): Promise<Project> {
  return invoke<Project>("create_project", { name });
}

export async function listProjects(): Promise<Project[]> {
  return invoke<Project[]>("list_projects");
}

export async function getProject(id: string): Promise<Project | null> {
  // Rust resolves to `null` when no project matches `id` and only rejects
  // on a real error, so a not-found and a genuine failure aren't conflated.
  return invoke<Project | null>("get_project", { id });
}

export async function importVideos(projectId: string, paths: string[]): Promise<Video[]> {
  // Rust walks the paths (recursing into folders), skips unsupported /
  // already-imported files, and returns only the newly created rows.
  // Source files stay where they are — import never copies or moves them.
  return invoke<Video[]>("import_videos", { projectId, paths });
}

export async function listVideos(projectId: string): Promise<Video[]> {
  return invoke<Video[]>("list_videos", { projectId });
}

// Looks up a single video by id (used by `LessonEditorView`, which is only
// handed a `videoId` — not its parent `projectId` — and needs `file_path`
// to build a playback URL via `convertFileSrc`). Rust resolves to `null`
// when no video matches `id`, mirroring `getProject`.
export async function getVideo(id: string): Promise<Video | null> {
  return invoke<Video | null>("get_video", { id });
}

// Marks a video row `transcript_status = 'error'` without an actual
// extraction/transcription attempt — used when the frontend itself
// short-circuits the pipeline (e.g. no OpenAI key saved), so the row still
// lands somewhere the existing Retry button can pick it up from, instead of
// being left stuck in `pending`/`audio_ready` with no way to retry.
export async function markVideoError(id: string): Promise<void> {
  await invoke("mark_video_error", { id });
}

// Runs ffmpeg/ffprobe (Rust-owned sidecars, see `src-tauri/src/ffmpeg.rs`)
// to probe the video's real duration and extract local audio, caching the
// result by content hash so re-importing an unchanged file skips the work.
// Never uploads video — see `coursecut-privacy-invariants`. `attempt` is
// stamped onto this call's "video-progress" events (1 for a fresh import,
// >1 for a Retry) — it's not incremented in Rust.
export async function extractAudioForVideo(videoId: string, attempt: number): Promise<Video> {
  return invoke<Video>("extract_audio_for_video", { videoId, attempt });
}

// Cuts `[start, end)` out of `videoId`'s source video into a small local
// WAV clip for segment playback (`TranscriptStageView`) — some real
// recordings have a container layout the webview's own media decoder is
// unreliable with, so this always plays a fresh, plain, single-track clip
// rather than seeking within the original file directly. Returns the local
// temp file path; pass it to `convertFileSrc` before using it as a media
// element's `src`. Caller must eventually pass the same path to
// `deletePlaybackClip` once done with it.
export async function prepareSegmentPlaybackClip(
  videoId: string,
  start: number,
  end: number,
): Promise<string> {
  return invoke<string>("prepare_segment_playback_clip", { videoId, start, end });
}

// Deletes a temp clip previously returned by `prepareSegmentPlaybackClip`.
export async function deletePlaybackClip(path: string): Promise<void> {
  await invoke("delete_playback_clip", { path });
}

export interface TranscriptSegment {
  id: string;
  video_id: string;
  start: number;
  end: number;
  text: string;
  keep: boolean;
}

// Sends only the video's already-extracted local audio file (see
// `src-tauri/src/ffmpeg.rs`'s `audio_path`) to OpenAI's Whisper API — never
// the source video, never SQLite content beyond what locates that audio
// file. See `coursecut-privacy-invariants`. Skips the API call and copies
// cached segments instead if another video shares this one's content hash
// and already has a transcript (PRD §7.4). `attempt` is stamped onto this
// call's "video-progress" events, same convention as `extractAudioForVideo`.
export async function transcribeVideo(videoId: string, attempt: number): Promise<Video> {
  return invoke<Video>("transcribe_video", { videoId, attempt });
}

// Must match `CHUNK_DURATION_THRESHOLD_SECS` in src-tauri/src/openai.rs —
// used to derive chunk boundaries client-side for the chunk sidebar
// (TranscriptStageView) without a round-trip, since chunking is purely a
// function of a video's duration and this constant.
export const TRANSCRIPT_CHUNK_SECONDS = 600;

// Must match `ffmpeg::MIN_TRAILING_CHUNK_SECS` in src-tauri/src/ffmpeg.rs —
// a trailing sliver shorter than this was never actually split into its own
// chunk during transcription, so the sidebar's chunk count must account for
// it too or it'll show a "phantom" final chunk that was never transcribed
// (and that `retranscribe_chunk` would then reject as out of range).
export const TRANSCRIPT_CHUNK_MIN_TRAILING_SECONDS = 1;

// Re-cuts and re-transcribes just `chunkIndex`'s ~10-minute time range of
// an already-transcribed long recording (see `retranscribe_chunk` in
// `src-tauri/src/openai.rs`), replacing only that range's
// `transcript_segments` rows — the rest of the transcript is untouched.
// Only the locally re-cut audio for that one chunk is uploaded to Whisper.
export async function retranscribeChunk(
  videoId: string,
  chunkIndex: number,
  attempt: number,
): Promise<Video> {
  return invoke<Video>("retranscribe_chunk", { videoId, chunkIndex, attempt });
}

export async function listTranscriptSegments(videoId: string): Promise<TranscriptSegment[]> {
  return invoke<TranscriptSegment[]>("list_transcript_segments", { videoId });
}

/** One Whisper word (`transcript_words`, docs/text-editing-plan.md §7.1).
 * Times are source-video seconds. A word belongs to the segment whose
 * [start, end) contains its `start`; its `removed` flag follows that
 * segment's `keep`. Whisper's word text has no punctuation. */
export interface TranscriptWord {
  id: string;
  video_id: string;
  idx: number;
  text: string;
  /** Whisper's text, set only when the user corrected the word. */
  original_text: string | null;
  start: number;
  end: number;
  removed: boolean;
  /** Why the app removed or suggests removing it. */
  suggested: "filler" | "hallucination" | null;
}

/** Empty for a video with no word timestamps yet (VTT import, or
 * transcribed before words were stored): offer `fetchWordTimestamps`. */
export async function listTranscriptWords(videoId: string): Promise<TranscriptWord[]> {
  return invoke<TranscriptWord[]>("list_transcript_words", { videoId });
}

/** Corrects words' text, keeping their timing (Script tab "Edit"). An
 * empty text is allowed for words an edit left without one; `null` puts
 * Whisper's text back. Returns the changed rows. Local only. */
export async function setTranscriptWordTexts(
  videoId: string,
  changes: { id: string; text: string | null }[],
): Promise<TranscriptWord[]> {
  return invoke<TranscriptWord[]>("set_transcript_word_texts", { videoId, changes });
}

/** AI voice settings (HCM feature 4). `enabled` is the privacy opt-in:
 * nothing is sent to OpenAI's speech endpoint until it's on. */
export interface VoiceSettings {
  enabled: boolean;
  voice: string;
  instructions: string;
}

export const AI_VOICES = [
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "fable",
  "nova",
  "onyx",
  "sage",
  "shimmer",
  "verse",
] as const;

export async function getVoiceSettings(): Promise<VoiceSettings> {
  return invoke<VoiceSettings>("get_voice_settings");
}

export async function saveVoiceSettings(settings: VoiceSettings): Promise<VoiceSettings> {
  return invoke<VoiceSettings>("save_voice_settings", { settings });
}

export interface VoiceLinePlacement {
  start: number;
  duration: number;
  rate: number;
  late_by: number;
}

export interface VoiceTrack {
  /** WAV in the app cache; play it with `convertFileSrc`. */
  path: string;
  duration: number;
  lines: VoiceLinePlacement[];
  generated: number;
  late_lines: number;
}

/** Reads each line with the AI voice (only lines not cached yet go to
 * OpenAI: their text only) and builds the lesson's voice track, saved as
 * the lesson's voice with the editor's `signature`. Emits
 * `"voice-progress"` `{ lesson_id, done, total }`. */
export async function generateLessonVoice(
  lessonId: string,
  lines: { text: string; start: number; end: number }[],
  lessonLength: number,
  signature: string,
): Promise<VoiceTrack> {
  return invoke<VoiceTrack>("generate_lesson_voice", { lessonId, lines, lessonLength, signature });
}

export interface SavedLessonVoice {
  track: VoiceTrack;
  signature: string;
  use_in_export: boolean;
}

/** The lesson's saved AI voice, or null (none yet, or its track file is
 * gone from the cache). */
export async function getLessonVoice(lessonId: string): Promise<SavedLessonVoice | null> {
  return invoke<SavedLessonVoice | null>("get_lesson_voice", { lessonId });
}

/** GPT-5.5's clearer wording for one script line (sends that line and its
 * neighbours' text, plus the user's optional `instructions`; needs the AI
 * voice opt-in). Nothing is saved. */
export async function improveVoiceLine(
  text: string,
  previous: string | null,
  next: string | null,
  instructions: string | null = null,
  systemPrompt: string | null = null,
): Promise<string> {
  return invoke<string>("improve_voice_line", { text, previous, next, instructions, systemPrompt });
}

/** Whether exports of the lesson use its AI voice instead of the recording. */
export async function setLessonVoiceExport(lessonId: string, useInExport: boolean): Promise<void> {
  await invoke("set_lesson_voice_export", { lessonId, useInExport });
}

export type PauseAction = "shorten" | "remove" | "keep";


// "Listen again for word-level editing": sends the video's already-extracted
// local audio to Whisper (same as transcription, see
// `coursecut-privacy-invariants`) and stores only word timestamps; the
// transcript segments are left as they are. A paid call: only on user action.
export async function fetchWordTimestamps(videoId: string, attempt: number): Promise<TranscriptWord[]> {
  return invoke<TranscriptWord[]>("fetch_word_timestamps", { videoId, attempt });
}

// Imports a local .vtt file as videoId's transcript, bypassing Whisper
// entirely — for videos where the user already has an accurate transcript
// from the recording platform (e.g. a Zoom/Teams .vtt export with real
// speaker names per cue). Local file parse + one DB transaction only, no
// network call — see `src-tauri/src/vtt.rs`/`import_vtt_transcript` in
// `src-tauri/src/db.rs`. Replaces the video's existing transcript_segments
// entirely and sets transcript_status to "transcribed".
export async function importVttTranscript(videoId: string, vttPath: string): Promise<Video> {
  return invoke<Video>("import_vtt_transcript", { videoId, vttPath });
}

// Transcript Mode editing (PRD §8.1) — pure local SQLite mutations, no
// OpenAI/network involvement. See `src-tauri/src/db.rs`.

export async function updateTranscriptSegment(id: string, keep: boolean): Promise<TranscriptSegment> {
  return invoke<TranscriptSegment>("update_transcript_segment", { id, keep });
}

export interface Lesson {
  id: string;
  video_id: string;
  title: string;
  summary: string | null;
  start: number;
  end: number;
  sort_order: number;
  // Nullable: unset for any future manually-created lesson that never went
  // through AI analysis.
  confidence: number | null;
  // One of "lesson" | "qna" | "discussion" | "break" | "silence" |
  // "duplicate" (PRD §7.5).
  kind: string;
  // "ai" for AI-suggested rows; reserved for future manual/edited rows.
  source: string;
}

// Sends only this video's transcript **text** (never audio, never video) to
// GPT-5.5 chat completions for lesson-boundary analysis (PRD §7.5). See
// `coursecut-privacy-invariants`. Replaces the video's AI-sourced lesson
// rows with the fresh suggestions (re-running is a clean replace, not an
// accumulation) and returns the full updated set. `attempt` is stamped onto
// this call's "video-progress" events, same convention as
// `extractAudioForVideo`/`transcribeVideo`.
export async function analyzeVideo(videoId: string, attempt: number): Promise<Lesson[]> {
  return invoke<Lesson[]>("analyze_video", { videoId, attempt });
}

export async function listLessons(videoId: string): Promise<Lesson[]> {
  return invoke<Lesson[]>("list_lessons", { videoId });
}

// One `{start, end}` range for `createLesson` below — already collapsed
// from a transcript-segment checkbox selection into contiguous runs by the
// caller (see `CreateLessonModal`), so a non-contiguous selection arrives
// here as more than one range.
export interface LessonSegmentRange {
  start: number;
  end: number;
}

// Creates a manually-built lesson (`source: "manual"`, not `"ai"`) from
// `segments`, one `lesson_segments` row per range — pure local SQLite
// mutation, see `src-tauri/src/db.rs`'s `create_lesson`. `source !==
// "ai"` means `analyzeVideo`'s re-analysis (`replace_ai_lessons_tx` in
// `openai.rs`, which deletes only `WHERE source = 'ai'`) never touches it.
export async function createLesson(
  videoId: string,
  title: string,
  segments: LessonSegmentRange[],
): Promise<Lesson> {
  return invoke<Lesson>("create_lesson", { videoId, title, segments });
}

// Lesson editing (PRD §8.1/§9) — patch/split/merge/delete/reorder, all pure
// local SQLite mutations (see `src-tauri/src/db.rs`). `updateLesson` uses
// patch semantics: omit (or pass `undefined` for) a field to leave it
// unchanged. Since `0006_lesson_segments.sql`, `start`/`end` are a cached
// bound derived from a lesson's segments and are no longer settable here —
// see `updateLessonSegment`/`addLessonSegment`/`deleteLessonSegment` below.
export async function updateLesson(
  id: string,
  patch: { title?: string; summary?: string },
): Promise<Lesson> {
  return invoke<Lesson>("update_lesson", {
    id,
    title: patch.title ?? null,
    summary: patch.summary ?? null,
  });
}

// Splits `segmentId` (which must belong to `lessonId`) into two at `atTime`
// (must be strictly inside that segment's current `[start, end)`); returns
// both resulting lesson rows.
export async function splitLesson(lessonId: string, segmentId: string, atTime: number): Promise<Lesson[]> {
  return invoke<Lesson[]>("split_lesson", { lessonId, segmentId, atTime });
}

// Merges `secondId` into `firstId` (both must belong to the same video);
// returns the merged row. `secondId`'s row is deleted.
export async function mergeLessons(firstId: string, secondId: string): Promise<Lesson> {
  return invoke<Lesson>("merge_lessons", { firstId, secondId });
}

// A lesson's segments (PRD §8.1/§9, `0006_lesson_segments.sql`) — a lesson
// is built from one or more, possibly overlapping and non-contiguous,
// segments of its source video. `lessons.start`/`.end` remain a read-only
// cached bound (min/max across these) kept in sync by Rust after every
// segment write; see `coursecut-data-model`.
export interface LessonSegment {
  id: string;
  lesson_id: string;
  start: number;
  end: number;
  sort_order: number;
}

// Result of `deleteLessonSegment`: deleting a lesson's last remaining
// segment deletes the lesson itself rather than leaving it with stale
// cached bounds — `lesson_deleted` tells the caller which happened.
export interface DeleteLessonSegmentResult {
  lesson_id: string;
  lesson_deleted: boolean;
}

// Read-only listing of a lesson's segments, in playback (`sort_order`) order.
export async function listLessonSegments(lessonId: string): Promise<LessonSegment[]> {
  return invoke<LessonSegment[]>("list_lesson_segments", { lessonId });
}

// Appends a new segment to `lessonId` (always added last); the parent
// lesson's cached `start`/`end` bound is recomputed on the Rust side. No
// overlap validation, by design — see `docs/lesson-segments-plan.md`.
export async function addLessonSegment(lessonId: string, start: number, end: number): Promise<LessonSegment> {
  return invoke<LessonSegment>("add_lesson_segment", { lessonId, start, end });
}

// Updates a segment's `start`/`end`; the parent lesson's cached bound is
// recomputed on the Rust side. Same no-overlap stance as `addLessonSegment`.
export async function updateLessonSegment(id: string, start: number, end: number): Promise<LessonSegment> {
  return invoke<LessonSegment>("update_lesson_segment", { id, start, end });
}

// Deletes a segment. If it was the lesson's only segment, the lesson itself
// is deleted instead (see `DeleteLessonSegmentResult`).
export async function deleteLessonSegment(id: string): Promise<DeleteLessonSegmentResult> {
  return invoke<DeleteLessonSegmentResult>("delete_lesson_segment", { id });
}

// Per-lesson AI segment edit (`docs/lesson-ai-edit-plan.md`) — the free-text
// prompt box on `LessonSegmentsView.tsx`. Sends only this lesson's current
// segment ranges, a windowed slice of the underlying video's transcript
// **text** (never audio, never video), and the user's instruction text to
// GPT-5.5 — see `coursecut-privacy-invariants`. Proposing a change is a pure
// network call with no DB write; `baseline` omitted (or `undefined`) means
// "start from this lesson's real current segments," which is what the main
// prompt box always does. Passing `baseline` (the popup's current, not-yet-
// applied proposal) is how the review popup's "Update proposal" refines
// without re-reading the DB — see `LessonSegmentsView`'s popup.
export async function previewLessonSegmentEdit(
  lessonId: string,
  instruction: string,
  baseline?: LessonSegmentRange[],
): Promise<LessonSegmentRange[]> {
  return invoke<LessonSegmentRange[]>("preview_lesson_segment_edit", {
    lessonId,
    instruction,
    baseline: baseline ?? null,
  });
}

// Commits `segments` — exactly what `previewLessonSegmentEdit` returned and
// the review popup displayed — as `lessonId`'s new `lesson_segments`,
// replacing whatever was there before. Synchronous local DB write, no
// network call. Rejects an empty `segments` array (the popup already
// disables Apply for that case, but Rust re-checks) rather than deleting
// the lesson as a side effect — see `src-tauri/src/openai.rs`'s
// `apply_lesson_segment_edit` docs.
export async function applyLessonSegmentEdit(
  lessonId: string,
  segments: LessonSegmentRange[],
): Promise<LessonSegment[]> {
  return invoke<LessonSegment[]>("apply_lesson_segment_edit", { lessonId, segments });
}

// Sets `sort_order` to each id's position in `orderedIds` — must be exactly
// the lesson's current set of segment ids (Rust rejects a partial/mismatched
// list rather than silently applying it). Doesn't change any segment's own
// start/end, only playback sequence.
export async function reorderLessonSegments(lessonId: string, orderedIds: string[]): Promise<void> {
  await invoke("reorder_lesson_segments", { lessonId, orderedIds });
}

// Replaces a lesson's segments with `ranges`, in order, in one transaction
// (rows keep their ids in order; extras deleted, missing ones added).
// Rejects an empty list. Used by undo/redo and the Script tab's cuts.
export async function replaceLessonSegments(lessonId: string, ranges: LessonSegmentRange[]): Promise<LessonSegment[]> {
  return invoke<LessonSegment[]>("replace_lesson_segments", { lessonId, ranges });
}

// A still-image overlay composited over a lesson's existing frames for
// [start, end) *during export only* (`0007_frame_overlays.sql`, lesson-
// scoped since `0009_frame_overlay_lesson_scoped.sql`) — never spliced into
// the timeline, never changes video duration/transcript segments/audio.
// `start`/`end` are *virtual, stitched* seconds into this lesson's own
// final-video timeline (0 = the start of this lesson's output — same
// coordinate space as `LessonPreviewPlayer`'s scrubber), not the source
// recording's raw seconds. `scale_percent` is the image's size as a
// percentage of the main video's own dimensions at export time (100 = fills
// the frame; below 100 shrinks the image toward the center, video visible
// around it). `x_percent`/`y_percent` place the (possibly shrunk) image
// within the frame: 0 = its left/top edge at the frame's left/top edge, 100
// = its right/bottom edge at the frame's right/bottom edge, 50 = centered
// on that axis (`0010_frame_overlay_position.sql`).
export interface FrameOverlay {
  id: string;
  lesson_id: string;
  image_path: string;
  start: number;
  end: number;
  scale_percent: number;
  x_percent: number;
  y_percent: number;
  created_at: string;
}

// An overlay whose file has one of these extensions is a video clip, not a
// still: it plays (silently — the lecture audio is kept) from its start, and
// holds its last frame if the window outlasts it. Same list as the export's
// `VIDEO_OVERLAY_EXTENSIONS` in ffmpeg.rs.
export const VIDEO_OVERLAY_EXTENSIONS = ["mp4", "mov", "m4v", "webm"];

export function isVideoOverlayPath(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return path.includes(".") && VIDEO_OVERLAY_EXTENSIONS.includes(ext);
}

// Read-only listing of a lesson's frame overlays, in start-time order.
export async function listFrameOverlays(lessonId: string): Promise<FrameOverlay[]> {
  return invoke<FrameOverlay[]>("list_frame_overlays", { lessonId });
}

export async function addFrameOverlay(
  lessonId: string,
  imagePath: string,
  start: number,
  end: number,
  scalePercent: number,
  xPercent: number,
  yPercent: number,
): Promise<FrameOverlay> {
  return invoke<FrameOverlay>("add_frame_overlay", {
    lessonId,
    imagePath,
    start,
    end,
    scalePercent,
    xPercent,
    yPercent,
  });
}

// `image_path`/`lesson_id` aren't editable — swapping the picture or moving
// an overlay to a different lesson is a delete + re-add, same as before.
export async function updateFrameOverlay(
  id: string,
  start: number,
  end: number,
  scalePercent: number,
  xPercent: number,
  yPercent: number,
): Promise<FrameOverlay> {
  return invoke<FrameOverlay>("update_frame_overlay", { id, start, end, scalePercent, xPercent, yPercent });
}

export async function deleteFrameOverlay(id: string): Promise<void> {
  await invoke("delete_frame_overlay", { id });
}

// A static shape layer (blurred or solid rect / rounded rect / ellipse)
// applied between `start` and `end` virtual seconds
// (`0012_lesson_regions.sql`), the same timeline as `FrameOverlay`. The rect
// is top-left + size, 0-100 percent of the output frame.
export type RegionShape = "rect" | "rounded" | "ellipse";
export type RegionFill = "blur" | "solid";

export interface LessonRegion {
  id: string;
  lesson_id: string;
  start: number;
  end: number;
  x_percent: number;
  y_percent: number;
  w_percent: number;
  h_percent: number;
  shape: RegionShape;
  fill: RegionFill;
  /** Blur radius in source pixels (1-100). */
  blur_strength: number;
  /** `#rrggbb`. */
  color: string;
  created_at: string;
}

// The editable fields of a region.
export type RegionInput = Omit<LessonRegion, "id" | "lesson_id" | "created_at">;

export async function listLessonRegions(lessonId: string): Promise<LessonRegion[]> {
  return invoke<LessonRegion[]>("list_lesson_regions", { lessonId });
}

export async function addLessonRegion(lessonId: string, region: RegionInput): Promise<LessonRegion> {
  return invoke<LessonRegion>("add_lesson_region", { lessonId, region });
}

export async function updateLessonRegion(id: string, region: RegionInput): Promise<LessonRegion> {
  return invoke<LessonRegion>("update_lesson_region", { id, region });
}

export async function deleteLessonRegion(id: string): Promise<void> {
  await invoke("delete_lesson_region", { id });
}

// When a crop applies (`0019_lesson_crop_ranges.sql`): a half-open
// `[start, end)` window in seconds on the lesson's virtual timeline (0 = the
// start of the lesson's output), like shape layers.
export interface CropRange {
  start: number;
  end: number;
}

// A lesson's crop (`0017_lesson_crop.sql`), one per lesson. It applies
// inside `ranges` (sorted, non-overlapping) and shows the full frame
// elsewhere; no ranges = the whole lesson.
// The rect is top-left + size, 0-100 percent of the SOURCE frame. The
// cropped picture is scaled to fit inside the frame minus `padding_percent`
// (of the shorter side, every edge), centred on `bg_color`, with an
// optional drop shadow. No row or `enabled: false` = no crop.
export interface LessonCrop {
  lesson_id: string;
  enabled: boolean;
  x_percent: number;
  y_percent: number;
  w_percent: number;
  h_percent: number;
  /** `#rrggbb`. */
  bg_color: string;
  padding_percent: number;
  shadow_enabled: boolean;
  /** CSS `box-shadow` blur radius in source pixels (0-200). */
  shadow_blur: number;
  /** 0-1. */
  shadow_opacity: number;
  /** Source pixels, down is positive (-200 to 200). */
  shadow_offset_y: number;
  /** Rounded-corner radius of the cropped picture and its shadow, source
   * pixels (0-500, 0 = square); capped at half the fitted picture's
   * shorter side. */
  corner_radius: number;
  /** When the crop applies; empty = the whole lesson. */
  ranges: CropRange[];
  updated_at: string;
}

// The editable fields of a crop.
export type CropInput = Omit<LessonCrop, "lesson_id" | "updated_at">;

export async function getLessonCrop(lessonId: string): Promise<LessonCrop | null> {
  return invoke<LessonCrop | null>("get_lesson_crop", { lessonId });
}

export async function upsertLessonCrop(lessonId: string, crop: CropInput): Promise<LessonCrop> {
  return invoke<LessonCrop>("upsert_lesson_crop", { lessonId, crop });
}

// A lesson's intro or outro (`0013_lesson_slides.sql`), at most one of
// each. `mode` "insert" plays it as its own clip before/after the lecture
// (adds time, silent); "overlay" shows it full-frame over the first/last
// `duration` seconds of the lesson's virtual timeline, optionally muting the
// lecture audio there. `image_path` is the picked image, or for a title card
// the PNG rendered by `renderTitleCardPng` and saved via `saveTitleCardPng`.
export type SlidePosition = "intro" | "outro";
export type SlideMode = "insert" | "overlay";
export type SlideKind = "image" | "title";

export interface LessonSlide {
  id: string;
  lesson_id: string;
  position: SlidePosition;
  mode: SlideMode;
  duration: number;
  kind: SlideKind;
  image_path: string;
  title: string;
  subtitle: string;
  /** `#rrggbb`. */
  bg_color: string;
  /** `#rrggbb`. */
  text_color: string;
  mute_audio: boolean;
  created_at: string;
}

export type SlideInput = Omit<LessonSlide, "id" | "lesson_id" | "created_at">;

export async function listLessonSlides(lessonId: string): Promise<LessonSlide[]> {
  return invoke<LessonSlide[]>("list_lesson_slides", { lessonId });
}

// Creates the slide at `slide.position`, or replaces the one already there.
export async function upsertLessonSlide(lessonId: string, slide: SlideInput): Promise<LessonSlide> {
  return invoke<LessonSlide>("upsert_lesson_slide", { lessonId, slide });
}

export async function deleteLessonSlide(id: string): Promise<void> {
  await invoke("delete_lesson_slide", { id });
}

// Saves a rendered title card PNG into the app cache and returns its path.
// Sent as the raw IPC body, not JSON.
export async function saveTitleCardPng(png: Uint8Array): Promise<string> {
  return invoke<string>("save_title_card_png", png);
}

export async function deleteLesson(id: string): Promise<void> {
  await invoke("delete_lesson", { id });
}

// Sets `sort_order` to each id's position in `orderedIds` — must be exactly
// the video's current set of lesson ids (Rust rejects a partial/mismatched
// list rather than silently applying it).
export async function reorderLessons(videoId: string, orderedIds: string[]): Promise<void> {
  await invoke("reorder_lessons", { videoId, orderedIds });
}

export async function deleteProject(id: string): Promise<void> {
  // Cascade delete of videos/lessons/etc. is handled by the schema's
  // ON DELETE CASCADE (see 0001_init.sql) — no app-level cascade needed.
  await invoke("delete_project", { id });
}

export async function deleteVideo(id: string): Promise<void> {
  // Cascade delete of transcript segments/lessons is handled by the
  // schema's ON DELETE CASCADE (see 0001_init.sql) — no app-level cascade
  // needed. Note: this does not remove the cached extracted-audio WAV file
  // from disk, since it's content-hash-keyed and may be shared with other
  // videos.
  await invoke("delete_video", { id });
}

// The OpenAI API key is BYOK (bring your own key) and lives in the OS
// keychain, never in SQLite — see `src-tauri/src/settings.rs`.

export interface KeyStatus {
  present: boolean;
  last_four: string | null;
}

export interface KeyTestResult {
  valid: boolean;
  message: string;
}

export async function saveOpenAiKey(key: string): Promise<void> {
  await invoke("save_openai_key", { key });
}

export async function getOpenAiKeyStatus(): Promise<KeyStatus> {
  return invoke<KeyStatus>("get_openai_key_status");
}

export async function testOpenAiKey(): Promise<KeyTestResult> {
  return invoke<KeyTestResult>("test_openai_key");
}

// Free-text user preferences (PRD §7.5) appended to the GPT-5.5 analysis
// prompt in `analyze_video` — not a secret, so this lives in SQLite's
// `app_settings` table (see `src-tauri/src/app_settings.rs`), unlike the
// API key above.
export async function saveAnalysisInstructions(instructions: string): Promise<void> {
  await invoke("save_analysis_instructions", { instructions });
}

export async function getAnalysisInstructions(): Promise<string | null> {
  return invoke<string | null>("get_analysis_instructions");
}

// Export queue (PRD §10-11, Milestone 7) — see `src-tauri/src/export.rs`.
// Purely local: cuts each of a lesson's `lesson_segments` from its
// already-imported source video into frame-accurately re-encoded clips and
// (for a multi-segment lesson) concatenates them into a single output MP4,
// run one at a time by a single app-wide background worker. Never uploads
// anything — see `coursecut-privacy-invariants`.

export interface ExportRow {
  id: string;
  lesson_id: string;
  output_path: string;
  // One of "queued" | "paused" | "running" | "done" | "failed" | "cancelled".
  status: string;
  created_at: string;
  // Fraction in [0, 1] of the lesson's own duration, updated while running.
  progress: number;
  // Set only when status === "failed".
  error: string | null;
  // Lesson/video ancestry, joined in by `list_exports` (see
  // `src-tauri/src/export.rs`) for Export History (PRD §11). Present on
  // every row `listExports` returns; other export commands (queue/pause/
  // resume/cancel/retry) return these as empty-string/zero placeholders
  // since their callers always re-fetch via `listExports` afterward rather
  // than rendering their return value directly — don't rely on these four
  // fields outside of a `listExports` result.
  lesson_title: string;
  lesson_start: number;
  lesson_end: number;
  video_file_path: string;
}

// Inserts one `queued` export row per lesson id, with an output filename
// derived from each lesson's title under `outputDir` (collision-checked so
// two lessons with the same/similar titles don't clobber each other).
// Actual encoding happens later, one at a time, in Rust's background
// worker — this only queues the work.
export async function queueExport(lessonIds: string[], outputDir: string): Promise<ExportRow[]> {
  return invoke<ExportRow[]>("queue_export", { lessonIds, outputDir });
}

// Scoped semantics (see `src-tauri/src/export.rs`'s module docs): pause/
// resume only ever apply to a job that hasn't started encoding yet
// (`queued` <-> `paused`). Calling either on a `running` export is
// rejected with a clear error rather than attempting to suspend a live
// ffmpeg process — not realistically portable across macOS/Windows.
export async function pauseExport(id: string): Promise<ExportRow> {
  return invoke<ExportRow>("pause_export", { id });
}

export async function resumeExport(id: string): Promise<ExportRow> {
  return invoke<ExportRow>("resume_export", { id });
}

// For a queued/paused job this just marks it cancelled. For a running job
// this actually kills the in-flight ffmpeg process.
export async function cancelExport(id: string): Promise<ExportRow> {
  return invoke<ExportRow>("cancel_export", { id });
}

// Resets a failed/cancelled job back to `queued` (clearing progress/error)
// so the background worker picks it up again.
export async function retryExport(id: string): Promise<ExportRow> {
  return invoke<ExportRow>("retry_export", { id });
}

// Read-only, project-scoped listing (joined through lessons -> videos),
// newest first. The editor filters this down to just the current video's
// lessons client-side.
export async function listExports(projectId: string): Promise<ExportRow[]> {
  return invoke<ExportRow[]>("list_exports", { projectId });
}

// Reveals an exported file in Finder (macOS) or Explorer (Windows).
export async function revealInFolder(path: string): Promise<void> {
  return invoke<void>("reveal_in_folder", { path });
}
