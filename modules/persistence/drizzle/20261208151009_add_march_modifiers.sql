ALTER TABLE "marches" ADD COLUMN "modifiers" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "spawn_arrivals" ADD COLUMN "modifiers" jsonb DEFAULT '[]'::jsonb NOT NULL;