-- When a lesson's crop (`0017_lesson_crop.sql`) applies. `ranges` is a JSON
-- array of `{"start": s, "end": e}` windows in virtual-timeline seconds,
-- exactly like `lesson_regions` (0012): 0 = the start of this lesson's own
-- output, half-open `[start, end)`, sorted and non-overlapping. Outside
-- every window the export shows the full, uncropped frame.
-- '[]' (the default, and every crop saved before this column) = the crop
-- covers the whole lesson, as before. See `export.rs::crop_for_segment`.
ALTER TABLE lesson_crop ADD COLUMN ranges TEXT NOT NULL DEFAULT '[]';
