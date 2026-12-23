CREATE TABLE "alliance_invites" (
	"alliance_id" uuid NOT NULL,
	"base_id" uuid NOT NULL,
	"by_base_id" uuid NOT NULL,
	"rank_id" text,
	"invited_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "alliance_invites_alliance_id_base_id_pk" PRIMARY KEY("alliance_id","base_id")
);
--> statement-breakpoint
ALTER TABLE "alliances" ADD COLUMN "join_policy" text DEFAULT 'request' NOT NULL;--> statement-breakpoint
ALTER TABLE "alliance_invites" ADD CONSTRAINT "alliance_invites_alliance_id_alliances_id_fk" FOREIGN KEY ("alliance_id") REFERENCES "public"."alliances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alliance_invites" ADD CONSTRAINT "alliance_invites_base_id_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alliance_invites" ADD CONSTRAINT "alliance_invites_by_base_id_bases_id_fk" FOREIGN KEY ("by_base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alliance_invites_alliance_idx" ON "alliance_invites" USING btree ("alliance_id","invited_at","base_id");--> statement-breakpoint
CREATE INDEX "alliance_invites_base_idx" ON "alliance_invites" USING btree ("base_id","invited_at","alliance_id");--> statement-breakpoint
CREATE INDEX "alliance_invites_expires_at_idx" ON "alliance_invites" USING btree ("expires_at");