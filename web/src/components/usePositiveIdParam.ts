import { useSyncExternalStore } from "react";

function subscribeLocation(update: () => void) {
  addEventListener("popstate", update);
  return () => removeEventListener("popstate", update);
}

export function usePositiveIdParam(name: string) {
  return useSyncExternalStore(subscribeLocation, () => {
    const value = new URLSearchParams(location.search).get(name);
    if (value === null) return undefined;
    const id = Number(value);
    return /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(id) ? id : null;
  });
}
