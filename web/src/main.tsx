import {createRoot} from "react-dom/client";
import "./tokens.css";
import "./app.css";
import {applyTheme} from "./lib/theme";
import App from "./App";
import Workspace from "./workspace/Workspace";

// One bundle, two pages: /app is the workspace (styled by assets/app.css, which app.html links); anything else is the landing page
const workspace = location.pathname.replace(/\/+$/, "") === "/app";
if (!workspace) applyTheme();
createRoot(document.getElementById("app")!).render(workspace ? <Workspace /> : <App />);
