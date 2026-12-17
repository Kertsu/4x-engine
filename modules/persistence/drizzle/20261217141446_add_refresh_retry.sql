ALTER TABLE "sessions" ADD COLUMN "retry_token_hash" text;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "retry_token_used_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_retry_token_with_time" CHECK (("sessions"."retry_token_hash" is null) = ("sessions"."retry_token_used_at" is null));