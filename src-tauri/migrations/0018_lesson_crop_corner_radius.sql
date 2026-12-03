-- Rounded corners for a lesson's cropped picture (`0017_lesson_crop.sql`).
-- `corner_radius` is in pixels of the composed (source-size) frame, like the
-- shadow sizes; 0 = square corners, the behaviour before this column. The
-- export clamps it to half the fitted picture's shorter side, and the shadow
-- follows the same rounded shape. See `ffmpeg.rs::resolve_crop`.
ALTER TABLE lesson_crop ADD COLUMN corner_radius INTEGER NOT NULL DEFAULT 0;
