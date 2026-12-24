ALTER TABLE "chat_messages" ADD COLUMN "recipient_base_id" uuid GENERATED ALWAYS AS (case when starts_with(channel_key, 'direct:') then
                case split_part(channel_key, ':', 2) when author_base_id::text
                    then split_part(channel_key, ':', 3) else split_part(channel_key, ':', 2)
                end::uuid end) STORED;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "read_by_recipient" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "chat_messages_unread_direct_idx" ON "chat_messages" USING btree ("recipient_base_id","author_base_id","seq") WHERE "chat_messages"."recipient_base_id" is not null and not "chat_messages"."read_by_recipient" and "chat_messages"."removed_at" is null;