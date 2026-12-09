import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

const appBasePath = import.meta.env.BASE_URL;
const currentHash = window.location.hash === "#/" ? "" : window.location.hash;
if (window.location.pathname !== appBasePath || currentHash !== window.location.hash) {
  window.history.replaceState(
    window.history.state,
    "",
    `${appBasePath}${window.location.search}${currentHash}`,
  );
}

createRoot(document.getElementById("root")!).render(<App />);
