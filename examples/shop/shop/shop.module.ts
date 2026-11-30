import { defineModule } from "telos/module";
import { orderRepository } from "./database/repositories/orders.repository.ts";
import { productRepository } from "./database/repositories/products.repository.ts";
import { db } from "./database/shop.database.ts";
import { announceOrder } from "./features/announceOrder/announceOrder.api.ts";
import { cancelOrder } from "./features/cancelOrder/cancelOrder.api.ts";
import { createProduct } from "./features/createProduct/createProduct.api.ts";
import { getOrder } from "./features/getOrder/getOrder.api.ts";
import { listOrders } from "./features/listOrders/listOrders.api.ts";
import { listOrdersReader } from "./features/listOrders/listOrders.reader.ts";
import { listProducts } from "./features/listProducts/listProducts.api.ts";
import { listProductsReader } from "./features/listProducts/listProducts.reader.ts";
import { placeOrder } from "./features/placeOrder/placeOrder.api.ts";
import { restock } from "./features/restock/restock.api.ts";
import { notifications } from "./ports/notifications/notifications.port.ts";
import { webhookUrl } from "./ports/notifications/notifications.secrets.ts";

export default defineModule({
	name: "shop",
	endpoints: {
		announceOrder,
		cancelOrder,
		createProduct,
		getOrder,
		listOrders,
		listProducts,
		placeOrder,
		restock,
	},
	databases: [db],
	ports: [notifications],
	repositories: [orderRepository, productRepository],
	readers: [listOrdersReader, listProductsReader],
	secrets: [webhookUrl],
});
