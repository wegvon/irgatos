import { useEffect, useState } from "react";

const STORED = "irgatos.team.theme";
type Theme = "dark" | "light";

function initialTheme(): Theme {
  try {
    const stored = localStorage.getItem(STORED);
    if (stored === "dark" || stored === "light") return stored;
  } catch {
    // private mode
  }
  return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

/** Follows the device until the person picks one with the toggle. */
export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState(initialTheme);
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", theme === "light" ? "#f6f5f2" : "#151515");
  }, [theme]);
  const toggle = () =>
    setTheme((current) => {
      const next = current === "dark" ? "light" : "dark";
      try {
        localStorage.setItem(STORED, next);
      } catch {
        // private mode
      }
      return next;
    });
  return [theme, toggle];
}
