CREATE TABLE "sales_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"taken_at" text NOT NULL,
	"placed_orders" integer NOT NULL,
	"cancelled_orders" integer NOT NULL,
	"revenue_cents" integer NOT NULL
);

