# AI voice: fit the video to the voice

Status: **plan**, 2026-11-25. Branch: `feature/ai-voice-script-improve`.
Extends `docs/hcm-improvements-plan.md` §4 (AI studio voice) and **reverses one of its decisions** (see §2).

The goal is the Clueso-style flow: you drop in a screen recording, and the app writes a clean script, voices it, and then edits the *video* around the voice. It cuts dead time, speeds up long clicking-through stretches, and holds a frame while the voice is still explaining.

---

## 1. The problem, traced to the code

With **Improve all lines**, the voice often ends well before the next line starts, which leaves long silences.

Why:

1. **The video is the master timeline.** `buildVoiceLines` (`src/lib/voice-script.ts`) gives every line a slot `[start, end)`: from where its first word was said to where the next line starts. `voice.rs::place_lines` starts each clip at `start`.
2. **Short clips are never handled.** In `place_lines`, a clip shorter than its slot plays at 1× and "the rest of the slot is silence". Only long clips are adjusted (sped up to `MAX_SPEEDUP` = 1.25×, then pushed late).
3. **Everything pushes the text shorter:**
   * `IMPROVE_SYSTEM_PROMPT` and `IMPROVE_LINE_TASK` (`voice.rs`): "must not be longer than the original … shorter is better".
   * The default editable prompt (`src/lib/improve-prompt.ts`, rule 4): "at or below 2.3 words per second". That's a ceiling with no floor.
   * The improve job itself removes fillers, false starts and Hinglish detours. Those took real time in the recording but disappear from the script.

So the better the rewrite, the more dead air. Prompt wording alone can't fix this, because the time the trainer spent clicking around without speaking has no text to "fill". The video has to adapt.

### Pre-existing bug found while checking (fix in Phase 0)

`generate_lesson_voice` makes the track `max(lesson_length, last_end)` long, so a voice that runs late past the lesson's end is kept. But `export::voice_placement` sets `total = intro + lesson_length + outro`, and `ffmpeg::voice_mux_args` does `atrim=0:total`. **The export cuts off the end of a voice that runs past the last frame.** The preview does the same, because the video wraps at the lesson's end.

---

## 2. Decision reversed

`hcm-improvements-plan.md` §4 says: *"The video is never frozen or stretched. This replaces the earlier 'freeze the last frame' idea, which would have changed the edited timeline under the overlays."*

This plan reverses that. Retiming the video is what removes the dead air. The overlay concern is real, and it's handled here by a **mapping layer** (§6) rather than by refusing to retime.

Fitting the video to the voice is **opt-in per lesson** ("Fit the video to the voice", off by default at first). With it off, every behaviour stays exactly as it is today.

---

## 3. Goals and non-goals

**Goals**

* No silence longer than about 0.6 s inside a voiced lesson, unless the screen is busy and can't be sped up any further.
* Idle screen time is cut, busy screen time is sped up, and a frame is held while the voice runs long.
* Nothing extra leaves the device. All screen analysis is local FFmpeg.
* Preview and export agree to within one frame.
* Overlays, blur shapes and slides stay on the content they were placed on.

**Non-goals (for now)**

* Syncing individual words to actions ("click **Save**" landing on the click frame). That's Phase 6.
* Zoom, cursor smoothing or auto-highlighting (StepCut territory, and clean-room because of Recordly's AGPL).
* Retiming a lesson *without* the AI voice. The recording's own audio can't survive cuts in the middle of a sentence.

---

## 4. Timelines

There are three timelines today, and two of them are related by plain offsets:

```
source recording ──(lesson_segments, 1×)──▶ lesson time ──(inserted intro/outro)──▶ export time
```

* **Source time:** `transcript_words`, `transcript_segments`, `lesson_segments`.
* **Lesson time** (the "virtual" or "final" timeline, 0 = first kept frame): `frame_overlays` (0009), `lesson_regions` (0012), overlay-mode slide windows, voice lines, `VoiceTrack`.
  * `text-editing-plan.md` §7.3 decided to move overlays and shapes to source time ("Phase 4, Overlays follow content"). **That hasn't been built.** Migration 0015 went to `lesson_voice` instead, so they're still on lesson time.
* **Export time:** lesson time shifted by an inserted intro.

This plan adds one step:

```
source ──▶ lesson time ──(RETIME PLAN: cut / speed / hold)──▶ output time ──(inserted intro/outro)──▶ export time
```

**Rule: content-anchored data stays where it's stored today. Only the renderers (export, preview) convert to output time.** A retime plan changes every time the voice is regenerated. If anything were *stored* in output time, every regenerate would quietly move blur boxes off the names they hide.

If §7.3's move to source time happens later, it chains in front: `source → lesson → output`. This plan doesn't depend on it.

---

## 5. The retime plan

### 5.1 Data

A plan is a list of pieces that covers lesson time `[0, L)` with no gaps, in order:

```rust
enum RetimePiece {
    /// Lesson [from, to) played at `speed` (1.0 = normal, 2.5 = 2.5× faster).
    Play { from: f64, to: f64, speed: f64 },
    /// Lesson [from, to) dropped: idle screen.
    Cut  { from: f64, to: f64 },
    /// The frame at lesson time `at` held for `seconds` (takes no lesson time).
    Hold { at: f64, seconds: f64 },
}
```

Output time is derived from the pieces and never stored. It's saved as `retime: Option<Vec<RetimePiece>>` in `VoiceTrack`, which is already JSON in `lesson_voice.track_json`. `#[serde(default)]` keeps old rows readable, so this needs no migration.

### 5.2 Mapping (Rust `retime.rs` + TS `src/lib/retime.ts`)

| Function | Rule |
|---|---|
| `lesson_to_output(t)` | Add up the output length of the pieces before `t`. Inside `Play`, divide by `speed`. Inside `Cut`, map to the cut's single output point. At a `Hold`'s `at`, map to the **start** of the hold. |
| `output_to_lesson(t)` | The inverse. Inside a `Hold`, return `at`. |
| `lesson_range_to_output(a, b)` | Output `[lesson_to_output(a), lesson_to_output(b))`. A range containing a `Hold`'s `at` **is extended over the hold**, since the same frame is on screen. A range lying entirely inside a `Cut` returns empty. |
| `output_length()` | Sum of `Play` lengths ÷ speed, plus `Hold` seconds. |

Both languages run the same JSON fixture file (`src-tauri/tests/fixtures/retime-cases.json`): `voice-script.test.ts` in TS, and `#[test]` in Rust reading the same file. This keeps the two implementations from drifting apart. The TS side only *maps*; only Rust *builds* plans.

### 5.3 Building a plan (`voice.rs::plan_retime`, pure, tested)

Inputs:

* the voice lines in lesson time
* each clip's natural length `d` (known after TTS)
* the idle intervals in lesson time (§5.4)
* `L`
* options

Each line's slot `[start, end)` gets a target of `d + BREATH`, where `BREATH` is about 0.25 s of air after the line. The stretch before the first line is a slot with no voice and a target of about 0.5 s.

Let `s` be the slot length:

* **`s > target` (too much time). Remove `excess = s − target`:**
  1. Cut idle intervals in the slot, longest first, each trimmed to leave `IDLE_KEEP` (about 0.2 s) at its edges, so a cut never lands right on a click.
  2. If there's still excess, speed up the remaining busy parts evenly: `speed = busy / (target − kept_idle)`, capped at `MAX_VIDEO_SPEED` (start at 3.0).
  3. If there's still excess, accept the leftover silence and record it on the line, so the tab can say "screen busy, couldn't shorten further".
* **`s < target` (voice runs long). Add `deficit = target − s`:**
  1. A deficit under about 0.15 s is ignored.
  2. Otherwise insert `Hold { at, seconds: deficit }`. `at` is the start of the **last idle interval in the slot** if there is one (the screen is already still there, so the hold can't be seen). If there isn't one, `at` is just before the slot's end.
  3. The voice is no longer sped up in this mode (rate stays 1.0). `MAX_SPEEDUP` only applies with fitting off.

The **voice placement** then follows the plan: each clip starts at `lesson_to_output(line.start)`, so no line starts late by construction. `late_lines` stays 0 in this mode.

Options, kept as constants first and moved into settings only if needed: `BREATH`, `IDLE_KEEP`, `MIN_IDLE` (0.5 s, the shortest interval that counts as idle), `MAX_VIDEO_SPEED`, `HOLD_MIN`.

### 5.4 Activity detection (local)

* FFmpeg `freezedetect` over the whole source video: `-vf scale=320:-2,fps=10,freezedetect=n=0.003:d=0.5 -an -f null -`. It reads `lavfi.freezedetect.freeze_start/end` from `metadata=print`.
* **Checked 2026-11-25 with the bundled `ffmpeg-aarch64-apple-darwin`:** the filters `freezedetect`, `mpdecimate`, `scdet`, `setpts`, `tpad` and `atempo` are all present. On a test clip (4 s motion, 6 s static, 4 s motion) it found exactly `freeze_start=4 freeze_end=10`. A 21-minute 1080p file took **15 s** on an M-series Mac, so about 45 s per hour of recording.
* Results are cached per video in `$APPCACHE/activity/<content_hash>-v1.json`, keyed by `ffmpeg::content_hash` and the parameters. It runs once per video, on the first Generate with fitting on, and shows "Analysing screen…" with progress.
* Mapped from source time into each lesson's time through its `lesson_segments` (the existing `finalToSource` / `virtualRangeToSourceRanges` logic, mirrored in Rust).
* **Tuning risk:** blinking carets, clocks and spinners in screen recordings count as "motion". `n=0.003` ignored a single blinking cursor in testing, but this needs checking on a real HCM recording (Spike S1). If it isn't good enough, the fallback is `mpdecimate` frame counts per 0.5 s window, or masking the taskbar strip.

### 5.5 Script length (makes the plan work less hard)

With fitting on, a shorter script is fine, because the video adapts. With fitting off, it still causes dead air. Either way, the improve request should know the time available:

* `improve_voice_line` gets a new `slot_seconds: Option<f64>` parameter. The frontend passes `line.end − line.start`.
* Fitting **off**: the line task changes from "must not be longer, shorter is better" to "aim for about `slot × WPS` words (−20 %…+0 %). Don't pad with filler, greetings or repetition; if the content is shorter, that's fine."
* Fitting **on**: "keep it as concise as the content allows; timing is handled by the video."
* `WPS` starts at 2.5 and gets calibrated from the cache: for the current voice, words ÷ natural clip seconds across generated clips. That's a free, local measurement.
* Rule 4 of `DEFAULT_IMPROVE_PROMPT` ("at or below 2.3 words per second") gets the same "aim for" wording. Users who already edited their copy in localStorage keep theirs.

---

## 6. Everything that has to follow the plan

| Item | Stored in | With fitting on |
|---|---|---|
| Image overlays (`frame_overlays`) | lesson time | Export and preview use `lesson_range_to_output`. A range inside a cut is dropped and a warning shown ("1 image overlay falls in a cut idle stretch"). |
| Blur and solid shapes (`lesson_regions`) | lesson time | Same as overlays, but a shape fully inside a cut is **kept and warned about**, never silently dropped (privacy, `text-editing-plan.md` §7.3). It can't show in the output, but the warning stops the user being surprised later. |
| Overlay-mode intro/outro slides | derived from `L` | Use the **output** length: `[0, N)` and `[L_out − N, L_out)`. Mute windows the same. |
| Inserted intro/outro | own piece | Unchanged. They're outside lesson time. |
| Voice track | lesson time today | Built on **output time** when fitting is on (§5.3). `VoiceTrack.duration` = `L_out`. |
| Crop | whole lesson | Unchanged. |
| Script-tab word highlight (`onFrameTime`) | source time | Output → lesson → source per frame. |
| "Length 12:40 → 9:05" readout | lesson time | Shows the output length when fitting is on. |

`script_hash` stays as it is. It already makes the export refuse a voice built on old segments or words. The retime plan is part of the saved voice, so it's covered by the same staleness check. Overlays and shapes aren't in the hash and don't need to be: they're mapped through the plan at render time, so moving one never needs a regenerate.

**Invariant:** fitting is used only when the AI voice is used in the export. If "Use the AI voice in exports" is off, the export ignores the plan and renders the lesson exactly as today. Cutting the recording mid-sentence would wreck its own audio.

---

## 7. Export

Today: each lesson segment (`ExportPiece::Segment`) is one `export_lesson` call (`-ss start -i src … -t len` plus the overlay/shape/crop/slide filter graph). The pieces are joined by stream-copy `concat_videos`, and the voice is muxed in one final pass (`mux_voice_track`).

With a plan:

1. **Split the plan per segment.** Each segment covers a known lesson-time range `[offset, offset + len)`, so it gets the plan pieces inside that range, in segment-local seconds.
2. **Put a retime chain first in the segment's filter graph**, before shapes, crop, overlays and slides:
   ```
   [0:v]trim=0:H1,select='not(between(t,c1a,c1b)+…)',setpts='<piecewise>/TB',fps=<src fps>,tpad=stop_mode=clone:stop_duration=h1[r0];
   [0:v]trim=H1:H2,setpts=PTS-STARTPTS,…[r1];
   [r0][r1]…concat=n=K:v=1:a=0[rt]
   ```
   * `select` drops cut frames. `setpts` uses a nested `if(lt(T,…))` piecewise linear expression for the speeds. `tpad` clones the last frame for each `Hold`, so the segment is split into sub-chains at hold points (holds are rare, a few per segment).
   * `fps=<source fps>` keeps every piece constant-frame-rate, so the stream-copy concat still works.
   * **Checked 2026-11-25** with the bundled FFmpeg on a 30 s test video. Plan: keep 0–5 s, cut 5–10 s, play 10–20 s at 3×, play 20–22 s, hold 2 s, play 22–30 s. Predicted output 20.333 s; actual **20.333 s, 610 frames at 30 fps**.
   * The existing graph then reads from `[rt]` instead of `[0:v]`. Its `enable='between(t,…)'` windows are given in **segment-local output** seconds (`overlays_for_segment` / `regions_for_segment` / `slides_for_segment` gain a "map through the plan" step).
   * Audio: the segment's own audio is dropped and a silent track (`anullsrc` with the stream params) is generated, so the concat pieces still match. The voice replaces it in the final pass anyway.
   * `-t` becomes the segment's **output** length.
3. **The single-segment fast path** gets the same chain. With no plan, every argument list stays byte-for-byte what it is today. That's tested, the same way the existing `lesson_cut_args` tests pin the plain case.
4. **Voice mux:** `total` is the output length plus inserted slides, and mute windows are mapped. This also fixes the Phase 0 bug, since the voice and the video are then the same length by construction.
5. **Expression size:** a 20-minute lesson might have about 150 cuts or speed changes per segment. Spike S2 checks that `select` / `setpts` expressions of that size parse and run at normal speed. **Fallback if they don't:** encode each `Play` run as its own sub-piece (`-ss/-t` + `setpts`) and concat. That's more FFmpeg spawns, but it's the same per-piece machinery that already exists.

---

## 8. Preview player (`LessonPreviewPlayer.tsx`)

Today the `<video>` drives everything: `virtualCurrentTime` comes from `video.currentTime`. A rAF loop jumps to the next segment at a segment's end and keeps the voice `<audio>` at lesson time. Inserted slides already use a **hold** (`startHold`: pause the video and show an image on a timer).

With a plan:

1. **The player owns an output clock.** A rAF tick advances `outputTime` by `dt × playbackRate` while playing. The scrubber, the time readout and `onVirtualTimeUpdate` all switch to output time when a plan is present, and to today's lesson time when it isn't.
2. **Each tick:** `lesson = output_to_lesson(outputTime)`, `source = finalToSource(segments, lesson)`. Then, by the piece that's current:
   * `Play`: `video.playbackRate = speed × userRate`. If the video drifts more than 0.1 s from `source`, re-seek.
   * `Cut`: covered automatically, because output time jumps over it, so the next `source` is past it and we seek. Hide seeks the same way as at segment joins today: hold the clock while `video.seeking`, as the voice sync already does.
   * `Hold`: pause the video on `at`'s frame while the clock runs (the same idea as `startHold`, without the slide image).
3. **The voice `<audio>`** is set to `outputTime` directly. That's simpler than today's code, which has to compensate for segment joins.
4. **Overlays, shapes and slides** are drawn with `lesson_range_to_output`, the same function export uses, so they match.
5. **Placing new items** (drawing a blur while paused at output 0:31) saves `output_to_lesson(0:31)`. You work with what you see, and the database keeps the content anchor.
6. **Risk: WKWebView `playbackRate`.** Tauri on macOS uses WKWebView. Rates above about 2–4× on 1080p H.264 can drop frames, and frequent short seeks stutter. Spike S3 measures this. **Fallback:** for `Play` pieces faster than what WKWebView handles smoothly, the preview shows the source frame stepped by seeks (choppy but correct), or renders a small low-res proxy of the retimed lesson with FFmpeg in the background (`ultrafast`, 540p) and plays that instead. Export is unaffected either way.

---

## 9. UI (AI voice tab, `VoicePanel.tsx`)

* A checkbox next to Generate: **"Fit the video to the voice"**, with the hint "cuts idle screen time, speeds up long clicking, holds a frame while the voice explains". It's saved per lesson in a new `lesson_voice.fit_video` column (migration `0018_lesson_voice_fit_video.sql`, default 0). Changing it makes the voice stale, like changing the voice.
* Summary after Generate: "Length 12:40 → 9:05 · 41 s idle cut · 6 stretches sped up (max 2.6×) · 3 frames held".
* Per line, it replaces the "late" flag: a small chip, "cut 3.2 s", "2.1×" or "held 1.4 s". Clicking the line plays from there, as today.
* Warnings: overlays or shapes that fall entirely in a cut (§6), and lines with leftover silence ("screen busy, couldn't shorten further").
* Later, Phase 5, the Clueso-style one-button flow: **"Auto-produce"** = Improve all → Generate → fit, with a review list at the end. That's just chaining the existing steps; nothing new on the engine side.

---

## 10. Privacy (`coursecut-privacy-invariants`)

* Activity detection is local FFmpeg on the local file. No new network traffic.
* `improve_voice_line` sends one extra number, the slot length in seconds. It's not content, and it stays behind the same `ai_voice_enabled` opt-in that's already checked in Rust.
* The retime plan and activity cache are derived timing data in the app cache and SQLite. No video or frames are written anywhere new apart from the optional preview proxy (§8 fallback), which lives in the app cache next to the existing playback clips.
* `independent-reviewer` checks the privacy checklist on every phase.

---

## 11. Phases

| Phase | Scope | Size | Depends on |
|---|---|---|---|
| **0. Fixes** | The voice tail cut off in export and preview (§1). The export `total` is `max(lesson_length, track end)` plus slides, and the export holds the last frame over the tail (`tpad` on the last piece); the preview holds the last frame. Tests for both. | ½ day | — |
| **1. Script length** | `slot_seconds` in `improve_voice_line`; "aim for" wording in `IMPROVE_SYSTEM_PROMPT`, `IMPROVE_LINE_TASK` and the default prompt; `WPS` calibrated from cached clips. Works without fitting. | ½–1 day | — |
| **Spikes** | **S1:** `freezedetect` thresholds on 2–3 real HCM recordings (dark mode, light mode, an Oracle page with a spinner). **S2:** a large `select`/`setpts` expression (150 pieces) on a 20-minute 1080p file, checked for time and correctness. **S3:** WKWebView `playbackRate` 1–4× and back-to-back seeks in the Tauri build. | 1 day | — |
| **2. Plan engine** | `retime.rs` (pieces, mapping, `plan_retime`) + `src/lib/retime.ts` (mapping only) + a shared JSON fixture tested from both sides. Activity detection + cache. **Cuts only** (no speed, no holds) behind `fit_video`. | 2–3 days | S1 |
| **3. Export** | Retime chain in `lesson_cut_args`; overlay/region/slide windows mapped; silent audio for the pieces; voice placed on output time; the fast path unchanged without a plan (pinned by tests). | 2–3 days | 2, S2 |
| **4. Preview + UI** | Output clock in `LessonPreviewPlayer`; mapping for overlays, shapes and slides; placing new items through `output_to_lesson`; tab checkbox, summary, per-line chips, warnings; migration 0018. | 2–3 days | 2, S3 |
| **5. Speed-up and holds** | Turn on `Play{speed>1}` and `Hold` in `plan_retime`; the export sub-chains with `tpad`; preview `playbackRate` and holds. Then "Auto-produce". | 2 days | 3, 4 |
| **6. Word-level sync** (optional) | Transcribe each generated clip locally with Whisper word timestamps (or use the existing endpoint, which would be a new privacy purpose), then align action words ("click", "select", "Save") with the nearest activity onset, and split a line's slot there. | 3+ days | 5 |

Each phase: `feature-implementer` → `independent-reviewer` (CLAUDE.md), `npm run typecheck && npm run lint && npm test`, `cargo test` in `src-tauri`, then a hands-on check in `npm run tauri dev` on a real recording.

Phases 2–4 ship **cuts only**. That alone removes most of the dead air (the gaps are mostly idle screen) and uses the simplest mapping, so the plumbing gets proven before speeds and holds are added.

---

## 12. Tests

* **Rust `plan_retime`:** an idle-only slot cuts down to the target; a busy slot speeds up and respects the cap; a busy slot with no room leaves silence and records it; a long voice adds a hold inside the last idle interval; the pre-roll slot; the plan always covers `[0, L)` with no gaps; output length = Σ voice + breaths + leftovers.
* **Mapping fixtures (both languages):** round trips `output_to_lesson(lesson_to_output(t)) == t` outside cuts; ranges across cut, speed and hold boundaries; a range entirely in a cut; a range containing a hold's `at`.
* **Export args:** plan → exact filter string (like the existing `lesson_cut_args` and `voice_mux_args` tests); no plan → unchanged arguments.
* **Integration (manual or `#[ignore]` with the sidecar):** a generated test video with a known plan → `ffprobe` duration and frame count match the plan (the S2 check above, kept as a test).
* **Voice placement:** with fitting on, there are no late lines and each clip starts at `lesson_to_output(line.start)`.

---

## 13. Risks

| Risk | Mitigation |
|---|---|
| False "idle" on a busy screen (cursor slowly moving to a button) | Keep `IDLE_KEEP` at the edges of every cut; `MIN_IDLE` 0.5 s; S1 tuning. Cuts are shown per line and fitting is a toggle. |
| A shape that hides personal data falls in a cut and then is "missing" if the plan changes | Shapes are kept in lesson time, never dropped from the database; they're remapped on every render and a warning is shown. |
| Large filter expressions | S2; per-sub-piece fallback (§7.5). |
| The preview stutters at high speed or after many seeks | S3; proxy fallback (§8.6). |
| TS and Rust mappings drift apart | One JSON fixture, run by both test suites. |
| Users relied on "video never changes" | Opt-in toggle, default off; summary and per-line chips make every change visible. |

---

## 14. Open questions

1. Should `MAX_VIDEO_SPEED` be a user setting (e.g. "Speed up busy parts up to 2× / 3× / 4×")? Proposed: a constant first, then decide after S1 and real use.
2. When fitting is on, should "Improve all" ask for a *more concise* script, since the video adapts anyway? That would give the shortest lessons, but loses some of the trainer's explanation.
3. Default on for new lessons once Phase 5 is stable?
4. Should `hcm-improvements-plan.md` §4 be updated to point here and mark the "never frozen" rule as replaced? Proposed: yes, in Phase 2's PR.

---

## 15. Open-source tools (reference, not dependencies)

Everything runs on the bundled FFmpeg (`freezedetect`, `select`, `setpts`, `tpad`, `fps`). No new runtime dependency is needed, and Python tools wouldn't fit the Tauri bundle anyway. Useful for tuning and ideas:

* **auto-editor** (WyattBlue): cuts by silence and motion (`--edit motion:threshold=0.02`). The source repo is **Unlicense** (public domain); its release binaries and bundled FFmpeg carry other licences. Good for comparing motion thresholds on HCM recordings during S1.
* **PySceneDetect**: **BSD-3-Clause**. Content-aware scene detection, a reference if `freezedetect` turns out too blunt.
* **WhisperX**: word-level alignment, relevant to Phase 6. Secondary sources say BSD-2-Clause; **check the LICENSE file in `m-bain/whisperX` before using any code.**
* **Don't copy:** Cap and Recordly (AGPL). See the StepCut clean-room rule.
