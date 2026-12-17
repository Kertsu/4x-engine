ALTER TABLE "reports" DROP CONSTRAINT "reports_base_id_bases_id_fk";
--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN "sequence" bigint NOT NULL GENERATED ALWAYS AS IDENTITY (sequence name "reports_sequence_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1);--> statement-breakpoint
CREATE INDEX "reports_inbox_idx" ON "reports" USING btree ("base_id","at","id");