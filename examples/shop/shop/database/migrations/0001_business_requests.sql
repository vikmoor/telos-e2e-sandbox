CREATE TABLE "business_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"operation" text NOT NULL,
	"request_key" uuid NOT NULL,
	"payload" text NOT NULL,
	"result" jsonb
);

--> statement-breakpoint
CREATE UNIQUE INDEX "business_requests_operation_key_unique" ON "business_requests" USING btree ("operation","request_key");
