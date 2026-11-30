import { ApiError } from "telos/browser";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { shop } from "~telos/browser";

type Product = Awaited<ReturnType<typeof shop.listProducts>>["products"][number];
type Order = Awaited<ReturnType<typeof shop.listOrders>>["orders"][number];

function describe(error: unknown): string {
	return error instanceof ApiError ? `${error.code}: ${error.message}` : String(error);
}

export function App() {
	const pendingCheckout = useRef<{ signature: string; id: string } | null>(null);
 const [products, setProducts] = useState<readonly Product[]>([]);
	const [orders, setOrders] = useState<readonly Order[]>([]);
	const [message, setMessage] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		const [{ products }, { orders }] = await Promise.all([shop.listProducts(), shop.listOrders({})]);
		setProducts(products);
		setOrders(orders);
	}, []);

	useEffect(() => {
		refresh().catch((error: unknown) => setMessage(describe(error)));
	}, [refresh]);

	const run = async (action: () => Promise<unknown>, success: string) => {
		try {
			await action();
			setMessage(success);
			await refresh();
		} catch (error) {
			setMessage(describe(error));
		}
	};

	const onCreateProduct = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const form = new FormData(event.currentTarget);
		const sku = String(form.get("sku"));
		void run(
			() =>
				shop.createProduct({
					sku,
					name: String(form.get("name")),
					priceCents: Number(form.get("priceCents")),
					stock: Number(form.get("stock")),
				}),
			`Created ${sku}`,
		);
		event.currentTarget.reset();
	};

	const onPlaceOrder = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const form = new FormData(event.currentTarget);
		const input = {
			customerEmail: String(form.get("email")),
			lines: [{
				productId: String(form.get("productId")),
				quantity: Number(form.get("quantity")),
			}],
		};
		const signature = JSON.stringify(input);
		if (pendingCheckout.current?.signature !== signature)
			pendingCheckout.current = { signature, id: crypto.randomUUID() };
		const checkoutId = pendingCheckout.current.id;
		void run(async () => {
			const result = await shop.placeOrder({ ...input, checkoutId });
			if (pendingCheckout.current?.id === checkoutId) pendingCheckout.current = null;
			return result;
		}, "Order placed");
	};

	return (
		<main style={{ fontFamily: "system-ui", maxWidth: 720, margin: "2rem auto", padding: "0 1rem" }}>
			<h1>Shop</h1>
			{message && <p data-testid="message" style={{ padding: "0.5rem", background: "#eef" }}>{message}</p>}

			<section>
				<h2>Products</h2>
				<table>
					<thead>
						<tr>
							<th>SKU</th>
							<th>Name</th>
							<th>Price</th>
							<th>Stock</th>
						</tr>
					</thead>
					<tbody>
						{products.map((product) => (
							<tr key={product.id} data-testid={`product-${product.sku}`}>
								<td>{product.sku}</td>
								<td>{product.name}</td>
								<td>{(product.priceCents / 100).toFixed(2)}</td>
								<td data-testid={`stock-${product.sku}`}>{product.stock}</td>
							</tr>
						))}
					</tbody>
				</table>
				<form onSubmit={onCreateProduct}>
					<input name="sku" placeholder="sku" required />
					<input name="name" placeholder="name" required />
					<input name="priceCents" type="number" placeholder="price (cents)" required />
					<input name="stock" type="number" placeholder="stock" defaultValue={0} />
					<button type="submit">Create product</button>
				</form>
			</section>

			<section>
				<h2>Place an order</h2>
				<form onSubmit={onPlaceOrder}>
					<input name="email" type="email" placeholder="customer email" required />
					<select name="productId" required>
						{products.map((product) => (
							<option key={product.id} value={product.id}>
								{product.sku}
							</option>
						))}
					</select>
					<input name="quantity" type="number" placeholder="quantity" defaultValue={1} />
					<button type="submit">Place order</button>
				</form>
			</section>

			<section>
				<h2>Orders</h2>
				<ul>
					{orders.map((order) => (
						<li key={order.id} data-testid={`order-${order.id}`}>
							{order.customerEmail}: {(order.totalCents / 100).toFixed(2)} ({order.status})
							{order.status === "placed" && (
								<button type="button" onClick={() => void run(() => shop.cancelOrder({ id: order.id }), "Order cancelled")}>
									Cancel
								</button>
							)}
						</li>
					))}
				</ul>
			</section>
		</main>
	);
}
