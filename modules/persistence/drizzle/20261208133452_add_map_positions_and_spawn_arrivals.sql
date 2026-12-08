CREATE TABLE "spawn_arrivals" (
	"spawn_id" text NOT NULL,
	"march_id" uuid NOT NULL,
	"arrives_at" timestamp with time zone NOT NULL,
	"army" jsonb NOT NULL,
	CONSTRAINT "spawn_arrivals_march_id_pk" PRIMARY KEY("march_id")
);
--> statement-breakpoint
ALTER TABLE "colonies" ADD COLUMN "x" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "colonies" ADD COLUMN "y" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "marches" ADD COLUMN "spawn_id" text NOT NULL;--> statement-breakpoint
ALTER TABLE "marches" ADD COLUMN "target_x" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "marches" ADD COLUMN "target_y" integer NOT NULL;--> statement-breakpoint
CREATE INDEX "spawn_arrivals_spawn_id_arrives_at_idx" ON "spawn_arrivals" USING btree ("spawn_id","arrives_at");--> statement-breakpoint
ALTER TABLE "colonies" ADD CONSTRAINT "colonies_position_key" UNIQUE("x","y");