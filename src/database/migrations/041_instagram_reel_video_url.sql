-- Playable reel video. Additive and nullable: existing rows keep their Instagram
-- page URL (`url`), thumbnail, position and status, and simply have no video yet.
-- `url` remains the original Instagram Reel link and is never used as a video source.
ALTER TABLE instagram_reels
  ADD COLUMN IF NOT EXISTS video_url TEXT;
