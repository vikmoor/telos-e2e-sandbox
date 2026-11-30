import {
	createBrowserHistory,
	type RouterHistory,
} from "@tanstack/react-router";
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";

export { href, parse, type Route } from "./routes.ts";

function hashPath(hash: string): string {
	const path = hash.replace(/^#\/?/u, "");
	return `/${path}`;
}

let browserHistory: RouterHistory | undefined;

export function consoleHistory(): RouterHistory {
	if (browserHistory) return browserHistory;
	const nativeReplace = history.replaceState.bind(history);
	browserHistory = createBrowserHistory({
		parseLocation: () => {
			// The GitHub manifest callback arrives at a real request path. The
			// outer search belongs to that flow (or to a device login link).
			const href =
				location.pathname === "/github/callback"
					? "/github/callback"
					: hashPath(location.hash);
			const query = href.indexOf("?");
			let state = history.state;
			// Browser-created hash entries have no router index. Adopt the
			// entry so address-bar navigation and subsequent Back work.
			if (!Number.isInteger(state?.__TSR_index)) {
				const key = Math.random().toString(36).slice(2);
				state = {
					...state,
					key,
					__TSR_key: key,
					__TSR_index: (browserHistory?.location.state.__TSR_index ?? -1) + 1,
				};
				nativeReplace(state, "");
			}
			return {
				href,
				pathname: query === -1 ? href : href.slice(0, query),
				search: query === -1 ? "" : href.slice(query),
				hash: "",
				state,
			};
		},
		createHref: (path) =>
			location.pathname === "/github/callback"
				? `/#${path}`
				: `${location.pathname}${location.search}#${path}`,
	});
	return browserHistory;
}

const subscribe = (listener: () => void) =>
	consoleHistory().subscribe(listener);
export const currentHash = () => `#${consoleHistory().location.href}`;

export function useConsoleHash(): string {
	return useSyncExternalStore(subscribe, currentHash);
}

export function navigateHash(hash: string) {
	const browser = consoleHistory();
	const path = hashPath(hash);
	if (path !== browser.location.href) browser.push(path);
}

export function replaceHash(hash: string) {
	const browser = consoleHistory();
	browser.replace(hashPath(hash), browser.location.state, {
		ignoreBlocker: true,
	});
}

/** Route existing hash links through the same history as typed Router links. */
export function installHashLinks(): () => void {
	const onClick = (event: MouseEvent) => {
		if (
			event.defaultPrevented ||
			event.button !== 0 ||
			event.metaKey ||
			event.altKey ||
			event.ctrlKey ||
			event.shiftKey
		) {
			return;
		}
		const link =
			event.target instanceof Element
				? event.target.closest<HTMLAnchorElement>("a[href]")
				: null;
		if (
			!link ||
			(link.target && link.target !== "_self") ||
			link.hasAttribute("download") ||
			!link.getAttribute("href")?.startsWith("#/")
		) {
			return;
		}
		event.preventDefault();
		navigateHash(link.hash);
	};
	// Canvas card links handle their own drawer history before this fallback.
	window.addEventListener("click", onClick);
	return () => window.removeEventListener("click", onClick);
}

/** Keep the canvas's confirmation UI and let the router manage history. */
export function useLeaveGuard(
	dirty: boolean,
	ask: (leave: () => void, stay: () => void) => void,
) {
	const latest = useRef(ask);
	latest.current = ask;
	useLayoutEffect(() => {
		if (!dirty) return;
		let resolve: ((block: boolean) => void) | undefined;
		const unblock = consoleHistory().block({
			blockerFn: ({ currentLocation, nextLocation }) => {
				if (currentLocation.href === nextLocation.href) return false;
				if (resolve) return true;
				return new Promise<boolean>((decision) => {
					resolve = decision;
					const finish = (block: boolean) => {
						resolve = undefined;
						decision(block);
					};
					latest.current(
						() => finish(false),
						() => finish(true),
					);
				});
			},
		});
		return () => {
			unblock();
			resolve?.(true);
		};
	}, [dirty]);
}
