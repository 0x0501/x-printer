import { createRouter, defaultParseSearch, stringifySearchWith } from "@tanstack/react-router"
import { routeTree } from "@/routeTree.gen"

export function getRouter() {
  return createRouter({
    routeTree,
    scrollRestoration: true,
    parseSearch(search) {
      const parsed = defaultParseSearch(search)
      if ("id" in parsed && typeof parsed.id === "number") parsed.id = new URLSearchParams(search).get("id")
      return parsed
    },
    stringifySearch: stringifySearchWith(JSON.stringify)
  })
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>
  }
}
