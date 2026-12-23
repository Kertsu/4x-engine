CREATE TABLE "arrival_bases" (
	"arrival_id" uuid NOT NULL,
	"base_id" uuid NOT NULL,
	"due_at" timestamp (3) with time zone NOT NULL,
	"rank" smallint NOT NULL,
	CONSTRAINT "arrival_bases_arrival_id_base_id_pk" PRIMARY KEY("arrival_id","base_id")
);
--> statement-breakpoint
CREATE TABLE "arrival_pauses" (
	"kind" text PRIMARY KEY NOT NULL,
	"held_until" timestamp (3) with time zone NOT NULL,
	"woken_at" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE TABLE "arrivals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"rank" smallint NOT NULL,
	"due_at" timestamp (3) with time zone NOT NULL,
	"world_id" uuid,
	"point_id" text,
	"detail_id" uuid,
	"retry_at" timestamp (3) with time zone,
	"tries" integer DEFAULT 0 NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"failure_group" text,
	"last_error" text,
	"first_failed_at" timestamp (3) with time zone,
	"failed_at" timestamp (3) with time zone,
	CONSTRAINT "arrivals_id_due_at_rank_key" UNIQUE("id","due_at","rank"),
	CONSTRAINT "arrivals_point" CHECK (("arrivals"."world_id" is null) = ("arrivals"."point_id" is null)),
	CONSTRAINT "arrivals_failure" CHECK (("arrivals"."failed_at" is null) = ("arrivals"."last_error" is null) and ("arrivals"."failed_at" is null) = ("arrivals"."first_failed_at" is null) and ("arrivals"."failed_at" is null) = ("arrivals"."retry_at" is null) and ("arrivals"."failed_at" is null) = ("arrivals"."failure_group" is null) and ("arrivals"."failures" = 0 or "arrivals"."failed_at" is not null) and "arrivals"."tries" <= "arrivals"."failures"),
	CONSTRAINT "arrivals_failure_group" CHECK ("arrivals"."failure_group" in ('brief', 'often', 'slowOnce', 'slow', 'slowForLong'))
);
--> statement-breakpoint
CREATE TABLE "ended_arrivals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"rank" smallint NOT NULL,
	"due_at" timestamp (3) with time zone NOT NULL,
	"base_ids" uuid[] NOT NULL,
	"world_id" uuid,
	"point_id" text,
	"detail_id" uuid,
	"tries" integer NOT NULL,
	"last_error" text,
	"failed_at" timestamp (3) with time zone,
	"how" text NOT NULL,
	"ended_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "ended_arrivals_how" CHECK ("ended_arrivals"."how" in ('failed', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "arrival_bases" ADD CONSTRAINT "arrival_bases_arrival_fk" FOREIGN KEY ("arrival_id","due_at","rank") REFERENCES "public"."arrivals"("id","due_at","rank") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "arrival_bases_order_idx" ON "arrival_bases" USING btree ("base_id","due_at","rank","arrival_id");--> statement-breakpoint
CREATE INDEX "arrivals_due_idx" ON "arrivals" USING btree ("due_at","rank","id");--> statement-breakpoint
CREATE INDEX "arrivals_point_idx" ON "arrivals" USING btree ("world_id","point_id","due_at","rank","id");--> statement-breakpoint
CREATE INDEX "arrivals_fresh_idx" ON "arrivals" USING btree ("due_at","rank","id") WHERE "arrivals"."failed_at" is null;--> statement-breakpoint
CREATE INDEX "arrivals_retry_idx" ON "arrivals" USING btree ("kind","failure_group","retry_at","id") WHERE "arrivals"."failed_at" is not null;--> statement-breakpoint
CREATE INDEX "ended_arrivals_order_idx" ON "ended_arrivals" USING btree ("due_at","rank","id");--> statement-breakpoint
CREATE INDEX "ended_arrivals_ended_at_idx" ON "ended_arrivals" USING btree ("ended_at");