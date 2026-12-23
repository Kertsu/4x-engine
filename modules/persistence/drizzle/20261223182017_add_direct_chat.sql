ALTER TABLE "chat_channels" ADD COLUMN "lower_base_id" uuid;--> statement-breakpoint
ALTER TABLE "chat_channels" ADD COLUMN "higher_base_id" uuid;--> statement-breakpoint
CREATE INDEX "chat_channels_lower_base_threads_idx" ON "chat_channels" USING btree ("lower_base_id","last_posted_at","higher_base_id") WHERE "chat_channels"."lower_base_id" is not null;--> statement-breakpoint
CREATE INDEX "chat_channels_higher_base_threads_idx" ON "chat_channels" USING btree ("higher_base_id","last_posted_at","lower_base_id") WHERE "chat_channels"."higher_base_id" is not null;--> statement-breakpoint
ALTER TABLE "chat_channels" ADD CONSTRAINT "chat_channels_direct_pair" CHECK (case when "chat_channels"."kind" = 'direct'
                then coalesce("chat_channels"."lower_base_id" < "chat_channels"."higher_base_id", false)
                else "chat_channels"."lower_base_id" is null and "chat_channels"."higher_base_id" is null end);