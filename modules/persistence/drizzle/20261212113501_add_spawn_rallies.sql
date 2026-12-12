CREATE TABLE "rallies" (
	"id" uuid PRIMARY KEY NOT NULL,
	"alliance_id" uuid NOT NULL,
	"target" jsonb NOT NULL,
	"leader_colony_id" uuid NOT NULL,
	"leader" jsonb NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"launch_at" timestamp with time zone NOT NULL,
	"arrives_at" timestamp with time zone NOT NULL,
	"recalled_at" timestamp with time zone,
	"capacity" bigint
);
--> statement-breakpoint
CREATE TABLE "rally_joins" (
	"rally_id" uuid NOT NULL,
	"colony_id" uuid NOT NULL,
	"march_id" uuid PRIMARY KEY NOT NULL,
	"deployment" jsonb NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"reaches_leader_at" timestamp with time zone NOT NULL,
	"recalled_at" timestamp with time zone,
	CONSTRAINT "rally_joins_rally_id_colony_id_key" UNIQUE("rally_id","colony_id")
);
--> statement-breakpoint
ALTER TABLE "spawn_arrivals" ALTER COLUMN "army" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "spawn_arrivals" ALTER COLUMN "modifiers" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "spawn_arrivals" ALTER COLUMN "modifiers" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "marches" ADD COLUMN "rally_id" uuid;--> statement-breakpoint
ALTER TABLE "marches" ADD COLUMN "rally_launch_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "spawn_arrivals" ADD COLUMN "rally_id" uuid;--> statement-breakpoint
ALTER TABLE "rally_joins" ADD CONSTRAINT "rally_joins_rally_id_rallies_id_fk" FOREIGN KEY ("rally_id") REFERENCES "public"."rallies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "rallies_alliance_id_arrives_at_idx" ON "rallies" USING btree ("alliance_id","arrives_at");--> statement-breakpoint
ALTER TABLE "spawn_arrivals" ADD CONSTRAINT "spawn_arrivals_rally_id_rallies_id_fk" FOREIGN KEY ("rally_id") REFERENCES "public"."rallies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spawn_arrivals" ADD CONSTRAINT "spawn_arrivals_rally_id_unique" UNIQUE("rally_id");--> statement-breakpoint
ALTER TABLE "marches" ADD CONSTRAINT "marches_rally_fields" CHECK (("marches"."rally_id" is null) = ("marches"."rally_launch_at" is null));--> statement-breakpoint
ALTER TABLE "spawn_arrivals" ADD CONSTRAINT "spawn_arrivals_deployment" CHECK (("spawn_arrivals"."rally_id" is null and "spawn_arrivals"."army" is not null and "spawn_arrivals"."modifiers" is not null) or ("spawn_arrivals"."rally_id" is not null and "spawn_arrivals"."march_id" = "spawn_arrivals"."rally_id" and "spawn_arrivals"."army" is null and "spawn_arrivals"."modifiers" is null));