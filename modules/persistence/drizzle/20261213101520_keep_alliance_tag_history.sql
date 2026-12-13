CREATE TABLE "alliance_tag_history" (
	"alliance_id" uuid NOT NULL,
	"replaced_at" timestamp with time zone NOT NULL,
	"tag" text,
	CONSTRAINT "alliance_tag_history_alliance_id_replaced_at_pk" PRIMARY KEY("alliance_id","replaced_at")
);
