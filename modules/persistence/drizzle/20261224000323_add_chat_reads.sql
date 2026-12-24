CREATE TABLE "chat_reads" (
	"channel_key" text NOT NULL,
	"base_id" uuid NOT NULL,
	"read_seq" bigint NOT NULL,
	CONSTRAINT "chat_reads_channel_key_base_id_pk" PRIMARY KEY("channel_key","base_id")
);
--> statement-breakpoint
ALTER TABLE "chat_reads" ADD CONSTRAINT "chat_reads_channel_key_chat_channels_key_fk" FOREIGN KEY ("channel_key") REFERENCES "public"."chat_channels"("key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_reads_base_id_idx" ON "chat_reads" USING btree ("base_id");