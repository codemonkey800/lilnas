CREATE TABLE "generation_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"user_name" text NOT NULL,
	"guild_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"request_message_id" text,
	"status" text NOT NULL,
	"task_type" text NOT NULL,
	"model" text NOT NULL,
	"endpoint" text NOT NULL,
	"body" jsonb,
	"inputs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"prompt_summary" text DEFAULT '' NOT NULL,
	"estimated_cost_usd" numeric(10, 4),
	"cost_note" text,
	"muapi_request_id" text,
	"outputs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"delivery_message_id" text,
	"chain_id" text,
	"step_index" integer DEFAULT 0 NOT NULL,
	"next_poll_at" timestamp,
	"poll_count" integer DEFAULT 0 NOT NULL,
	"delivery_attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"submitted_at" timestamp,
	"completed_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "generation_settings" (
	"id" text PRIMARY KEY DEFAULT 'default' NOT NULL,
	"data" jsonb,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "generation_jobs_status_next_poll_at_idx" ON "generation_jobs" USING btree ("status","next_poll_at");--> statement-breakpoint
CREATE INDEX "generation_jobs_user_id_created_at_idx" ON "generation_jobs" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "generation_jobs_channel_id_created_at_idx" ON "generation_jobs" USING btree ("channel_id","created_at");--> statement-breakpoint
CREATE INDEX "generation_jobs_chain_id_idx" ON "generation_jobs" USING btree ("chain_id");--> statement-breakpoint
CREATE INDEX "generation_jobs_delivery_message_id_idx" ON "generation_jobs" USING btree ("delivery_message_id");