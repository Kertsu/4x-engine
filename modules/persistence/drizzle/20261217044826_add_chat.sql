CREATE TABLE "chat_channels" (
	"key" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"last_seq" bigint NOT NULL,
	"last_posted_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chat_messages" (
	"channel_key" text NOT NULL,
	"seq" bigint NOT NULL,
	"id" uuid NOT NULL,
	"kind" text NOT NULL,
	"author_base_id" uuid NOT NULL,
	"author" jsonb NOT NULL,
	"text" text NOT NULL,
	"posted_at" timestamp with time zone NOT NULL,
	"removed_at" timestamp with time zone,
	CONSTRAINT "chat_messages_channel_key_seq_pk" PRIMARY KEY("channel_key","seq"),
	CONSTRAINT "chat_messages_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "chat_posters" (
	"channel_key" text NOT NULL,
	"base_id" uuid NOT NULL,
	"last_posted_at" timestamp with time zone NOT NULL,
	CONSTRAINT "chat_posters_channel_key_base_id_pk" PRIMARY KEY("channel_key","base_id")
);
--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_channel_key_chat_channels_key_fk" FOREIGN KEY ("channel_key") REFERENCES "public"."chat_channels"("key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_author_base_id_bases_id_fk" FOREIGN KEY ("author_base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_posters" ADD CONSTRAINT "chat_posters_channel_key_chat_channels_key_fk" FOREIGN KEY ("channel_key") REFERENCES "public"."chat_channels"("key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_posters" ADD CONSTRAINT "chat_posters_base_id_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;