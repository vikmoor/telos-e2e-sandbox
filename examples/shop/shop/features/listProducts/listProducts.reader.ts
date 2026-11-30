import { asc } from "drizzle-orm";
import { reader } from "telos/reader";
import { toProduct } from "~shop/database/repositories/products.repository.ts";
import { products } from "~shop/database/schema/index.ts";
import { db } from "~shop/database/shop.database.ts";
import type { Product } from "~shop/domain/product.ts";

export const listProductsReader = reader(
	"ListProducts",
	{ database: db },
	(r) => async (): Promise<Product[]> =>
		r.rows(r.db.select().from(products).orderBy(asc(products.sku)), toProduct),
);
