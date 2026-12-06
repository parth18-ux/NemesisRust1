import {createRoot} from "react-dom/client";
import "./tokens.css";
import "./app.css";
import {applyTheme} from "./lib/theme";
import App from "./App";

applyTheme();
createRoot(document.getElementById("app")!).render(<App />);
