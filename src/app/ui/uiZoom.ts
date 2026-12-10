import {
  applyUiScale,
  loadUiScale,
  saveUiScale,
  UI_SCALE_DEFAULT,
  zoomInUiScale,
  zoomOutUiScale,
} from "../../features/settings/model/uiScale";

/** The menu bar's zoom commands: each saves the new scale, then applies it. */
export function zoomUiIn() {
  void applyUiScale(saveUiScale(zoomInUiScale(loadUiScale())));
}

export function zoomUiOut() {
  void applyUiScale(saveUiScale(zoomOutUiScale(loadUiScale())));
}

export function resetUiZoom() {
  saveUiScale(UI_SCALE_DEFAULT);
  void applyUiScale(UI_SCALE_DEFAULT);
}
