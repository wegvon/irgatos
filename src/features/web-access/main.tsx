import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import { WebApp } from "./page/App";
import { restoreAppearance, trackVisualViewport } from "./page/theme";
import { applyLook } from "./page/vigil/look";
import { ToastHost } from "./page/ui/parts";
import "../../styles/index.css";
import "./page/web.css";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./page/vigil/vigil.css";

/**
 * Browser access page. The Mac serves it to phones and tablets over
 * Tailscale; everything it shows comes from the running app.
 */
// Before the theme: Vigil forces the light one.
applyLook();
restoreAppearance();
trackVisualViewport();

// The Mac only sends a token back here when it did not match. Either way it
// should not stay in the address bar.
const triedToken = new URLSearchParams(location.search).has("token");
if (triedToken) history.replaceState(null, "", `/${location.hash}`);

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <ToastHost>
      <WebApp triedToken={triedToken} />
    </ToastHost>
  </StrictMode>,
);
