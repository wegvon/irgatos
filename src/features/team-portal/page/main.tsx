import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import { PortalApp } from "./PortalApp";
import "./team.css";

/**
 * Staff portal page. The boss's Mac serves it over a Cloudflare Tunnel to
 * company staff; it loads nothing of the workspace app.
 */
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <PortalApp />
  </StrictMode>,
);
