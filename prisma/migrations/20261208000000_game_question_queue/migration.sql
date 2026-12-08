ALTER TABLE "game_sessions"
  ADD COLUMN "question_order" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  ADD COLUMN "timer_started_at" TIMESTAMP(3);

-- Existing rounds keep their original start; new timed rounds start only after
-- the browser has loaded the first question.
UPDATE "game_sessions" SET "timer_started_at" = "started_at";
