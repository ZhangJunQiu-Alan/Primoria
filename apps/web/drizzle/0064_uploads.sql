CREATE TABLE "chat_attachments" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"file_name" text NOT NULL,
	"mime_type" text NOT NULL,
	"byte_length" integer NOT NULL,
	"bytes" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "upload_parts" (
	"owner_id" text NOT NULL,
	"upload_id" text NOT NULL,
	"part_index" integer NOT NULL,
	"bytes" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "upload_parts_owner_id_upload_id_part_index_pk" PRIMARY KEY("owner_id","upload_id","part_index")
);
--> statement-breakpoint
ALTER TABLE "chat_attachments" ADD CONSTRAINT "chat_attachments_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "upload_parts" ADD CONSTRAINT "upload_parts_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_attachments_owner_created_idx" ON "chat_attachments" USING btree ("owner_id","created_at");--> statement-breakpoint
CREATE INDEX "chat_attachments_created_idx" ON "chat_attachments" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "upload_parts_created_idx" ON "upload_parts" USING btree ("created_at");