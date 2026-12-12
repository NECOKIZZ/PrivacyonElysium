import { Buffer } from "buffer";
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer ??= Buffer; // snarkjs and tlock expect Node's Buffer

import "@fontsource-variable/inter";
import "@fontsource-variable/inter-tight";
import "@fontsource-variable/geist";
import "./styles.css";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Hub } from "./pages/Hub";
import { ActivityPage } from "./pages/Activity";
import { EloscapePage } from "./projects/eloscape/EloscapePage";
import { MontraPage } from "./projects/montra/MontraPage";
import { PantheonPage } from "./projects/pantheon/PantheonPage";
import { HyperflowPage } from "./projects/hyperflow/HyperflowPage";

function useRoute() {
  // old links (/#/eloscape) still land on the right page, at the clean address
  if (/^#\/./.test(window.location.hash)) window.history.replaceState(null, "", "/" + window.location.hash.replace(/^#\/?/, ""));
  const read = () => window.location.pathname.replace(/^\/+|\/+$/g, "");
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const on = () => (setRoute(read()), window.scrollTo(0, 0));
    window.addEventListener("popstate", on);
    return () => window.removeEventListener("popstate", on);
  }, []);
  return route;
}

function App() {
  const route = useRoute();
  if (route === "activity") return <ActivityPage />;
  if (route === "eloscape") return <EloscapePage />;
  if (route === "montra") return <MontraPage />;
  if (route === "pantheon") return <PantheonPage />;
  if (route === "hyperflow") return <HyperflowPage />;
  return <Hub />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
