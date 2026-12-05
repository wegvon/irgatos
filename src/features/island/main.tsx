import React from "react";
import ReactDOM from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  applyAccentColor,
  applyThemeDarkLightness,
  applyThemePalette,
  applyThemePreference,
  applyThemeTint,
  loadAccentColor,
  loadThemeDarkLightness,
  loadThemeHue,
  loadThemePalette,
  loadThemePreference,
  loadThemeSaturation,
} from "../settings/model/appearance";
import { Island } from "./ui/Island";
import "../../styles/index.css";

/**
 * Only the theme: the island draws its own card on a clear window. Applied
 * again whenever its content changes, since the theme may have changed in a
 * workspace window since.
 */
function applyAppearance() {
  document.documentElement.classList.add("is-mac");
  applyThemePalette(loadThemePalette());
  applyAccentColor(loadAccentColor());
  applyThemeTint(loadThemeHue(), loadThemeSaturation());
  applyThemeDarkLightness(loadThemeDarkLightness());
  const scheme = applyThemePreference(loadThemePreference());
  void getCurrentWindow()
    .setTheme(scheme)
    .catch(() => undefined);
}

applyAppearance();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Island onChanged={applyAppearance} />
  </React.StrictMode>,
);
