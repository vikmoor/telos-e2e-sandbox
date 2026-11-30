CREATE TABLE "telos_idempotency" (
	"operation" text NOT NULL,
	"request_key" text NOT NULL,
	"input" jsonb NOT NULL,
	"result" jsonb,
	CONSTRAINT "telos_idempotency_operation_request_key_pk" PRIMARY KEY("operation","request_key")
);

--> statement-breakpoint
-- Preserve successful requests so deploying this change does not repeat business effects.
INSERT INTO "telos_idempotency" ("operation", "request_key", "input", "result")
SELECT CASE "operation"
  WHEN 'order' THEN 'shop.placeOrder'
  WHEN 'restock' THEN 'shop.restock'
  ELSE "operation"
END,
"request_key"::text,
"payload"::jsonb,
CASE WHEN "result" IS NULL THEN NULL
  ELSE jsonb_build_object('value', jsonb_build_object('ok', true, 'value', "result"->'value'))
END
FROM "business_requests";
--> statement-breakpoint
DROP TABLE "business_requests";
