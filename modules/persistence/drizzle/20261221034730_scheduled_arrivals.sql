CREATE TABLE "arrival_bases" (
	"arrival_id" uuid NOT NULL,
	"base_id" uuid NOT NULL,
	"due_at" timestamp (3) with time zone NOT NULL,
	"rank" smallint NOT NULL,
	CONSTRAINT "arrival_bases_arrival_id_base_id_pk" PRIMARY KEY("arrival_id","base_id")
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
	CONSTRAINT "arrivals_id_due_at_rank_key" UNIQUE("id","due_at","rank"),
	CONSTRAINT "arrivals_point" CHECK (("arrivals"."world_id" is null) = ("arrivals"."point_id" is null))
);
--> statement-breakpoint
ALTER TABLE "arrival_bases" ADD CONSTRAINT "arrival_bases_arrival_fk" FOREIGN KEY ("arrival_id","due_at","rank") REFERENCES "public"."arrivals"("id","due_at","rank") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "arrival_bases_order_idx" ON "arrival_bases" USING btree ("base_id","due_at","rank","arrival_id");--> statement-breakpoint
CREATE INDEX "arrivals_due_idx" ON "arrivals" USING btree ("due_at","rank","id");--> statement-breakpoint
CREATE INDEX "arrivals_point_idx" ON "arrivals" USING btree ("world_id","point_id","due_at","rank","id");