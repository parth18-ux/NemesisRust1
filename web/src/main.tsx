import {createRoot} from "react-dom/client";
import "./tokens.css";
import "./shared.css";
import "./app.css";
import App from "./App";
import Workspace from "./workspace/Workspace";

// One bundle, two pages: /app is the workspace (styled by assets/tokens.css and app.css, which app.html links); anything else is the landing page
const workspace = location.pathname.replace(/\/+$/, "") === "/app";
createRoot(document.getElementById("app")!).render(workspace ? <Workspace /> : <App />);
