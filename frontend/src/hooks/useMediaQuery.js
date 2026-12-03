import { useSyncExternalStore } from "react";

/** True while the CSS media query matches (false where matchMedia is missing, e.g. tests). */
export function useMediaQuery(query) {
  return useSyncExternalStore(
    (onChange) => {
      const list = typeof window !== "undefined" && window.matchMedia ? window.matchMedia(query) : null;
      list?.addEventListener?.("change", onChange);
      return () => list?.removeEventListener?.("change", onChange);
    },
    () => (typeof window !== "undefined" && window.matchMedia ? window.matchMedia(query).matches : false),
    () => false
  );
}
